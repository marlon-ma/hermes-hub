"""SQLite-backed, local-only context-memory retrieval.

This module deliberately separates persisted raw conversation records from
approved memories eligible for prompt injection.  A record is never eligible
merely because it is recent or semantically similar: scope and review status
are hard filters.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import math
import re
import sqlite3
import time
import uuid
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Iterable, Sequence


class MemoryScope(StrEnum):
    COMPANY = "company"
    ACTOR = "actor"
    PROJECT = "project"
    THREAD = "thread"


class MemoryStatus(StrEnum):
    CANDIDATE = "candidate"
    APPROVED = "approved"
    SUPERSEDED = "superseded"
    EXPIRED = "expired"
    REJECTED = "rejected"


class SourceType(StrEnum):
    APPROVED_KNOWLEDGE = "approved_knowledge"
    EXPLICIT_FACT = "explicit_fact"
    PROJECT_DECISION = "project_decision"
    SESSION_SUMMARY = "session_summary"
    RAW_CHAT = "raw_chat"
    # Distilled from a user's own imported chat archive (Know Yourself).
    IMPORTED_ARCHIVE = "imported_archive"


_TOKEN_RE = re.compile(r"[\w-]+", re.UNICODE)


def _normalize_token(token: str) -> str:
    token = token.casefold()
    # A deliberately small local normalizer, not a language model or a claim of
    # full stemming. It fixes common English singular/plural retrieval misses
    # without touching CJK tokens or destructive forms such as "status".
    if token.isascii() and len(token) > 4:
        if token.endswith("ies") and len(token) > 5:
            return token[:-3] + "y"
        if token.endswith("s") and not token.endswith(("ss", "us", "is")):
            return token[:-1]
    return token


def _tokens(text: str) -> set[str]:
    return {_normalize_token(token) for token in _TOKEN_RE.findall(text) if len(token) > 1}


def _hash_vector(tokens: Iterable[str], dimensions: int = 256) -> list[float]:
    vector = [0.0] * dimensions
    for token in tokens:
        digest = hashlib.blake2b(token.encode("utf-8"), digest_size=8).digest()
        bucket = int.from_bytes(digest, "big") % dimensions
        vector[bucket] += 1.0
    norm = math.sqrt(sum(value * value for value in vector))
    return [value / norm for value in vector] if norm else vector


def _cosine(left: Sequence[float], right: Sequence[float]) -> float:
    return sum(a * b for a, b in zip(left, right))


# ---------------------------------------------------------------------------
# Unified-store time handling.
#
# The personal runtime's distilled-memory store (knowyourself/memory.db) keeps
# timestamps as ISO-8601 UTC text (human-readable, lexically sortable, and
# identical to archive.db). This engine historically used unix-epoch REALs.
# The helpers below convert in both directions so the plugin can share that
# store while keeping its internal arithmetic in epoch seconds. Mixed legacy
# values (already-written REALs) are accepted on read.
# ---------------------------------------------------------------------------

def _fmt_iso(epoch: float | None) -> str | None:
    """Format an epoch as ISO-8601 UTC with Z, or None for missing values."""
    if epoch is None:
        return None
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%S.%fZ"
    )


def _parse_iso(value: object) -> float | None:
    """Parse an ISO-8601 (or legacy epoch) timestamp to epoch seconds."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        text = str(value)
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        return datetime.datetime.fromisoformat(text).timestamp()
    except (TypeError, ValueError):
        return None


def _durability_of(metadata: str) -> float:
    """Durability (0..1) stored in the metadata JSON by the distill pipeline.

    High durability means the fact is expected to still hold in a year
    (identity, preferences, decisions) — such facts should barely decay.
    Unknown values default to a moderate 0.6 (slower than transient facts).
    """
    try:
        meta = json.loads(metadata or "{}")
        if isinstance(meta, dict):
            value = meta.get("durability")
            if value is not None:
                return min(1.0, max(0.0, float(value)))
    except (TypeError, ValueError):
        pass
    return 0.6


@dataclass(frozen=True)
class MemoryRecord:
    id: str
    content: str
    scope: MemoryScope
    actor_id: str | None
    project_id: str | None
    thread_id: str | None
    source_type: SourceType
    source_anchor: str | None
    authority: int
    importance: int
    status: MemoryStatus
    observed_at: float
    valid_from: float | None
    valid_to: float | None
    created_at: float | None = None
    updated_at: float | None = None
    last_retrieved_at: float | None = None
    retrieval_count: int = 0
    sensitivity: str = "normal"
    metadata: str = "{}"

    @classmethod
    def new(
        cls,
        *,
        content: str,
        scope: MemoryScope,
        source_type: SourceType,
        actor_id: str | None = None,
        project_id: str | None = None,
        thread_id: str | None = None,
        source_anchor: str | None = None,
        authority: int = 1,
        importance: int = 1,
        status: MemoryStatus = MemoryStatus.APPROVED,
        observed_at: float | None = None,
        valid_from: float | None = None,
        valid_to: float | None = None,
        sensitivity: str = "normal",
        metadata: str = "{}",
    ) -> "MemoryRecord":
        if not content.strip():
            raise ValueError("memory content cannot be empty")
        if scope is MemoryScope.ACTOR and not actor_id:
            raise ValueError("actor-scoped memory requires immutable actor_id")
        if not 0 <= authority <= 3 or not 0 <= importance <= 3:
            raise ValueError("authority and importance must be in [0, 3]")
        now = time.time()
        return cls(
            id=str(uuid.uuid4()), content=content.strip(), scope=scope,
            actor_id=actor_id, project_id=project_id, thread_id=thread_id,
            source_type=source_type, source_anchor=source_anchor,
            authority=authority, importance=importance, status=status,
            observed_at=observed_at if observed_at is not None else now,
            valid_from=valid_from, valid_to=valid_to, created_at=now,
            updated_at=now, sensitivity=sensitivity, metadata=metadata,
        )


@dataclass(frozen=True)
class ScoredMemory:
    record: MemoryRecord
    score: float
    relevance: float
    recency: float


@dataclass(frozen=True)
class ContextSelection:
    records: list[MemoryRecord]
    rendered: str
    scores: list[ScoredMemory] = field(default_factory=list)


class ContextMemoryStore:
    """A local memory store with hard isolation before ranking.

    The store has no network client and never imports chat records by itself.
    Callers must explicitly approve a record before `search()` can return it.
    """

    def __init__(self, path: Path | str):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.path)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON")
        self._create_schema()

    def _create_schema(self) -> None:
        self._conn.executescript("""
        CREATE TABLE IF NOT EXISTS memories (
            id TEXT PRIMARY KEY,
            content TEXT NOT NULL,
            scope TEXT NOT NULL,
            actor_id TEXT,
            project_id TEXT,
            thread_id TEXT,
            source_type TEXT NOT NULL,
            source_anchor TEXT,
            authority INTEGER NOT NULL CHECK(authority BETWEEN 0 AND 3),
            importance INTEGER NOT NULL CHECK(importance BETWEEN 0 AND 3),
            status TEXT NOT NULL,
            observed_at REAL NOT NULL,
            valid_from REAL,
            valid_to REAL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            last_retrieved_at REAL,
            retrieval_count INTEGER NOT NULL DEFAULT 0,
            sensitivity TEXT NOT NULL DEFAULT 'normal',
            metadata TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_memory_scope
            ON memories(scope, actor_id, project_id, thread_id, status);
        CREATE INDEX IF NOT EXISTS idx_memory_lifecycle
            ON memories(status, valid_from, valid_to, observed_at);
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
            content, content='memories', content_rowid='rowid', tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
            INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
            INSERT INTO memories_fts(memories_fts, rowid, content)
            VALUES ('delete', old.rowid, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content ON memories BEGIN
            INSERT INTO memories_fts(memories_fts, rowid, content)
            VALUES ('delete', old.rowid, old.content);
            INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
        END;
        CREATE TABLE IF NOT EXISTS curation_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            record_id TEXT NOT NULL REFERENCES memories(id),
            action TEXT NOT NULL,
            reason TEXT NOT NULL,
            created_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_curation_events_record
            ON curation_events(record_id, created_at);
        CREATE TABLE IF NOT EXISTS session_summaries (
            session_id TEXT PRIMARY KEY,
            actor_id TEXT NOT NULL,
            project_id TEXT,
            thread_id TEXT,
            summary TEXT NOT NULL,
            source_anchor TEXT NOT NULL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_session_summaries_scope
            ON session_summaries(actor_id, project_id, thread_id, updated_at);
        """)
        self._ensure_columns()
        self._conn.commit()

    def _ensure_columns(self) -> None:
        """Add the plugin's columns to a store the distill pipeline already owns.

        The personal runtime's canonical memory.db is written by
        ``personal_import`` (which has its own schema); this engine opens the
        same file. CREATE TABLE IF NOT EXISTS is a no-op there, so the
        plugin-only lifecycle/usage columns must be added idempotently. All
        columns are TEXT ISO-8601 to match the distilled store; the dataclass
        layer converts to/from epoch internally.
        """
        table_columns: dict[str, list[tuple[str, str]]] = {
            "memories": [
                ("created_at", "TEXT"),
                ("updated_at", "TEXT"),
                ("last_retrieved_at", "TEXT"),
            ],
            "session_summaries": [
                ("created_at", "TEXT"),
                ("updated_at", "TEXT"),
            ],
        }
        for table, additions in table_columns.items():
            existing = {
                str(row["name"])
                for row in self._conn.execute(f"PRAGMA table_info({table})").fetchall()
            }
            for name, column_type in additions:
                if name not in existing:
                    self._conn.execute(
                        f"ALTER TABLE {table} ADD COLUMN {name} {column_type}"
                    )

    def close(self) -> None:
        self._conn.close()

    def upsert(self, record: MemoryRecord) -> None:
        # Named columns (not positional): the shared distilled store appends
        # the plugin-only columns after the importer's own, so column order
        # differs between a fresh plugin DB and a unified one.
        self._conn.execute(
            """
            INSERT INTO memories (
                id, content, scope, actor_id, project_id, thread_id,
                source_type, source_anchor, authority, importance, status,
                observed_at, valid_from, valid_to, created_at, updated_at,
                last_retrieved_at, retrieval_count, sensitivity, metadata
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                content=excluded.content, scope=excluded.scope,
                actor_id=excluded.actor_id, project_id=excluded.project_id,
                thread_id=excluded.thread_id, source_type=excluded.source_type,
                source_anchor=excluded.source_anchor, authority=excluded.authority,
                importance=excluded.importance, status=excluded.status,
                observed_at=excluded.observed_at, valid_from=excluded.valid_from,
                valid_to=excluded.valid_to, updated_at=excluded.updated_at,
                last_retrieved_at=excluded.last_retrieved_at,
                retrieval_count=excluded.retrieval_count,
                sensitivity=excluded.sensitivity, metadata=excluded.metadata
            """,
            (
                record.id, record.content, record.scope.value,
                record.actor_id, record.project_id, record.thread_id,
                record.source_type.value, record.source_anchor,
                record.authority, record.importance, record.status.value,
                _fmt_iso(record.observed_at), _fmt_iso(record.valid_from),
                _fmt_iso(record.valid_to), _fmt_iso(record.created_at),
                _fmt_iso(record.updated_at), _fmt_iso(record.last_retrieved_at),
                record.retrieval_count, record.sensitivity, record.metadata,
            ),
        )
        self._conn.commit()

    def record_curation_event(self, record_id: str, *, action: str, reason: str) -> None:
        self._conn.execute(
            "INSERT INTO curation_events(record_id, action, reason, created_at) VALUES (?, ?, ?, ?)",
            (record_id, action, reason, _fmt_iso(time.time())),
        )
        self._conn.commit()

    def curation_event_count(self, record_id: str) -> int:
        row = self._conn.execute(
            "SELECT COUNT(*) FROM curation_events WHERE record_id = ?", (record_id,)
        ).fetchone()
        return int(row[0])

    def save_session_summary(
        self, *, session_id: str, actor_id: str, summary: str,
        source_anchor: str, project_id: str | None = None, thread_id: str | None = None,
    ) -> None:
        if not session_id or not actor_id or not summary.strip() or not source_anchor:
            raise ValueError("session summary requires session, actor, content, and source anchor")
        now = time.time()
        self._conn.execute("""
            INSERT INTO session_summaries (
                session_id, actor_id, project_id, thread_id, summary,
                source_anchor, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET
                actor_id=excluded.actor_id, project_id=excluded.project_id,
                thread_id=excluded.thread_id, summary=excluded.summary,
                source_anchor=excluded.source_anchor, updated_at=excluded.updated_at
        """, (
            session_id, actor_id, project_id, thread_id, summary.strip(),
            source_anchor, _fmt_iso(now), _fmt_iso(now),
        ))
        self._conn.commit()

    def get_session_summary(self, session_id: str, *, actor_id: str) -> str | None:
        row = self._conn.execute(
            "SELECT summary FROM session_summaries WHERE session_id = ? AND actor_id = ?",
            (session_id, actor_id),
        ).fetchone()
        return str(row[0]) if row else None

    @staticmethod
    def _record(row: sqlite3.Row) -> MemoryRecord:
        data = dict(row)
        data["scope"] = MemoryScope(data["scope"])
        data["source_type"] = SourceType(data["source_type"])
        data["status"] = MemoryStatus(data["status"])
        for name in (
            "observed_at", "valid_from", "valid_to", "created_at",
            "updated_at", "last_retrieved_at",
        ):
            data[name] = _parse_iso(data.get(name))
        return MemoryRecord(**data)

    def _eligible(
        self,
        *,
        actor_id: str,
        project_id: str | None = None,
        thread_id: str | None = None,
        now: float | None = None,
    ) -> list[MemoryRecord]:
        if not actor_id:
            raise ValueError("actor_id is required for context selection")
        now = time.time() if now is None else now
        clauses = [
            "status = ?",
            # Unified stores keep ISO-8601 text; legacy plugin stores kept
            # epoch REALs. Compare each representation the way it was written.
            "(valid_from IS NULL OR valid_from = ''"
            " OR (typeof(valid_from) IN ('integer','real') AND valid_from <= ?)"
            " OR (julianday(valid_from) <= julianday(?)))",
            "(valid_to IS NULL OR valid_to = ''"
            " OR (typeof(valid_to) IN ('integer','real') AND valid_to >= ?)"
            " OR (julianday(valid_to) >= julianday(?)))",
        ]
        now_iso = _fmt_iso(now)
        args: list[object] = [
            MemoryStatus.APPROVED.value, now, now_iso, now, now_iso,
        ]
        scope_clauses = ["scope = ?", "(scope = ? AND actor_id = ?)"]
        scope_args: list[object] = [
            MemoryScope.COMPANY.value, MemoryScope.ACTOR.value, actor_id,
        ]
        if project_id:
            scope_clauses.append("(scope = ? AND project_id = ?)")
            scope_args.extend([MemoryScope.PROJECT.value, project_id])
        if thread_id:
            scope_clauses.append("(scope = ? AND thread_id = ?)")
            scope_args.extend([MemoryScope.THREAD.value, thread_id])
        clauses.append("(" + " OR ".join(scope_clauses) + ")")
        args.extend(scope_args)
        rows = self._conn.execute(
            f"SELECT * FROM memories WHERE {' AND '.join(clauses)}", args
        ).fetchall()
        return [self._record(row) for row in rows]

    @staticmethod
    def _score(query: str, record: MemoryRecord, now: float) -> ScoredMemory:
        query_tokens = _tokens(query)
        record_tokens = _tokens(record.content)
        union = query_tokens | record_tokens
        lexical = len(query_tokens & record_tokens) / len(union) if union else 0.0
        semantic_lite = max(0.0, _cosine(_hash_vector(query_tokens), _hash_vector(record_tokens)))
        relevance = 0.45 * lexical + 0.55 * semantic_lite

        authority = record.authority / 3.0
        # Repeatedly recalled memories earn a saturating usefulness boost
        # (the "testing effect"): a memory the agent keeps surfacing is one
        # the owner keeps needing, so it should outrank idle peers.
        use_boost = 0.12 * math.log2(1.0 + max(0, record.retrieval_count))
        importance = min(1.0, (record.importance / 3.0) + use_boost)

        # Freshness is measured from the LAST retrieval when one exists
        # (Mem0 / Claude Code mtime pattern): a memory that keeps being used
        # stays hot even if it was first observed long ago. First-time
        # candidates fall back to when the fact was observed.
        durability = _durability_of(record.metadata)
        base_ts = record.last_retrieved_at or record.observed_at
        age_days = max(0.0, now - base_ts) / 86_400 if base_ts else 0.0
        if durability >= 0.8:
            # Durable facts (identity, stable preferences, decisions) should
            # not fade with age at all.
            raw_recency = 1.0
        else:
            # Ephemeral facts decay on an Ebbinghaus curve whose half-life
            # shrinks as durability drops (30d at durability 0, ~12d at 0.9).
            half_life_days = max(7.0, 30.0 * (1.0 - 0.6 * durability))
            raw_recency = math.exp(-age_days / half_life_days)
        # Mem0-style soft floor: stale memories are dampened (0.3x) but never
        # vanish — a strong lexical/semantic match still wins when it is the
        # only right answer.
        recency = 0.3 + 0.7 * raw_recency

        # Relevance stays dominant; recency remains a soft tie-breaker.
        score = 0.55 * relevance + 0.25 * authority + 0.10 * importance + 0.10 * recency
        return ScoredMemory(record=record, score=score, relevance=relevance, recency=recency)

    def search(
        self,
        query: str,
        *,
        actor_id: str,
        project_id: str | None = None,
        thread_id: str | None = None,
        limit: int = 5,
        now: float | None = None,
    ) -> list[MemoryRecord]:
        if not query.strip():
            return []
        now = time.time() if now is None else now
        eligible = self._eligible(
            actor_id=actor_id, project_id=project_id, thread_id=thread_id, now=now
        )
        query_tokens = _tokens(query)
        # The built-in backend is intentionally local and deterministic. Until
        # a reviewed semantic embedder is configured, zero lexical overlap is
        # not evidence of relevance and must not pollute prompt context.
        related = [item for item in eligible if query_tokens & _tokens(item.content)]
        ranked = sorted(
            (self._score(query, item, now) for item in related),
            key=lambda item: (item.score, item.relevance, -len(item.record.content)),
            reverse=True,
        )[:max(0, limit)]
        self._mark_retrieved([item.record.id for item in ranked], now)
        return [item.record for item in ranked]

    def select_for_context(
        self,
        query: str,
        *,
        actor_id: str,
        budget_chars: int = 2_400,
        project_id: str | None = None,
        thread_id: str | None = None,
        now: float | None = None,
    ) -> ContextSelection:
        now = time.time() if now is None else now
        candidates = self.search(
            query, actor_id=actor_id, project_id=project_id, thread_id=thread_id,
            limit=20, now=now,
        )
        records: list[MemoryRecord] = []
        lines: list[str] = []
        used = 0
        for record in candidates:
            line = f"- [{record.scope.value}/{record.source_type.value}] {record.content}"
            if record.source_anchor:
                line += f" (source: {record.source_anchor})"
            extra = len(line) + (1 if lines else 0)
            if used + extra > budget_chars:
                continue
            lines.append(line)
            records.append(record)
            used += extra
        rendered = "## Retrieved local context\n" + "\n".join(lines) if lines else ""
        scored = [self._score(query, record, now) for record in records]
        return ContextSelection(records=records, rendered=rendered, scores=scored)

    def _mark_retrieved(self, ids: list[str], now: float) -> None:
        if not ids:
            return
        self._conn.executemany(
            "UPDATE memories SET last_retrieved_at=?, retrieval_count=retrieval_count+1 WHERE id=?",
            [(_fmt_iso(now), item) for item in ids],
        )
        self._conn.commit()
