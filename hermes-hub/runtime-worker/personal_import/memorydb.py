"""memory.db writer, compatible with the deployed hawala-memory schema.

If the database already has a `memories` table (the deployed container case),
no DDL is run at all — we only insert. A fresh path (local dev/tests) gets the
same three-table schema created.
"""

from __future__ import annotations

import json
import pathlib
import sqlite3
import uuid
from datetime import UTC, datetime

_NS = uuid.NAMESPACE_URL

_SCHEMA = """
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    scope TEXT NOT NULL,
    actor_id TEXT,
    project_id TEXT,
    thread_id TEXT,
    source_type TEXT NOT NULL DEFAULT '',
    source_anchor TEXT NOT NULL DEFAULT '',
    authority INTEGER NOT NULL DEFAULT 0,
    importance INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'candidate',
    observed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    valid_from TEXT,
    valid_to TEXT,
    retrieval_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT,
    updated_at TEXT,
    last_retrieved_at TEXT,
    sensitivity TEXT NOT NULL DEFAULT 'none',
    metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS curation_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE IF NOT EXISTS session_summaries (
    session_id TEXT PRIMARY KEY,
    actor_id TEXT,
    project_id TEXT,
    thread_id TEXT,
    summary TEXT NOT NULL DEFAULT '',
    source_anchor TEXT NOT NULL DEFAULT '',
    created_at TEXT,
    updated_at TEXT
);
"""

# Graph layer on top of the flat memories table (2026-08-09).
#
# The distilled memories stay the system of record; these tables add the
# entity-relation view the Memory page renders. All DDL is idempotent so an
# existing container gets the graph tables on the next connect without a
# migration step. Indexes mirror the queries graph_snapshot runs: entity
# lookups by normalized name, relation lookups from either endpoint, and the
# memory list's kind/importance ordering.
_GRAPH_SCHEMA = """
CREATE TABLE IF NOT EXISTS entities (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    normalized TEXT NOT NULL UNIQUE,
    entity_type TEXT NOT NULL DEFAULT 'other'
        CHECK (entity_type IN ('person', 'organization', 'project', 'place', 'topic', 'tool', 'other')),
    importance INTEGER NOT NULL DEFAULT 1,
    first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    metadata TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS entities_type_idx ON entities (entity_type);
CREATE INDEX IF NOT EXISTS entities_last_seen_idx ON entities (last_seen_at DESC);

CREATE TABLE IF NOT EXISTS memory_relations (
    id TEXT PRIMARY KEY,
    subject_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    predicate TEXT NOT NULL,
    object_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    confidence REAL NOT NULL DEFAULT 1.0,
    strength INTEGER NOT NULL DEFAULT 1,
    first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    metadata TEXT NOT NULL DEFAULT '{}',
    UNIQUE (subject_id, predicate, object_id)
);
CREATE INDEX IF NOT EXISTS memory_relations_object_idx ON memory_relations (object_id);
CREATE INDEX IF NOT EXISTS memory_relations_predicate_idx ON memory_relations (predicate);

CREATE TABLE IF NOT EXISTS memory_entity_links (
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'mentions'
        CHECK (role IN ('subject', 'object', 'mentions')),
    PRIMARY KEY (memory_id, entity_id)
);
CREATE INDEX IF NOT EXISTS memory_entity_links_entity_idx ON memory_entity_links (entity_id);

-- The kind lives inside metadata JSON, so the list query's ORDER BY needs an
-- index that understands it; this is the hot path on the Memory page.
CREATE INDEX IF NOT EXISTS memories_kind_importance_idx
    ON memories (status, json_extract(metadata, '$.kind'), importance DESC);
"""

_ENTITY_TYPES = {"person", "organization", "project", "place", "topic", "tool", "other"}
_ROLES = {"subject", "object", "mentions"}


def connect(db_path: pathlib.Path, *, check_same_thread: bool = True) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), check_same_thread=check_same_thread)
    conn.row_factory = sqlite3.Row
    # All DDL is idempotent (CREATE TABLE IF NOT EXISTS), so run it on every
    # open: a deployed volume whose memories table predates the current schema
    # still gets later tables (e.g. session_summaries) and columns without a
    # manual migration step.
    conn.executescript(_SCHEMA)
    # Graph tables are additive on every connect; CREATE IF NOT EXISTS makes
    # this safe for both fresh databases and deployed containers.
    conn.executescript(_GRAPH_SCHEMA)
    _ensure_columns(conn)
    return conn


def _ensure_columns(conn: sqlite3.Connection) -> None:
    """Add columns introduced after a store was first created (idempotent).

    The deployed container volumes predate the unified-store columns; opening
    them must not require a manual migration. Timestamps are ISO-8601 text so
    the archive layer, the Memory page, and the hawala-memory context engine
    all read the same values.
    """
    additions: dict[str, list[tuple[str, str]]] = {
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
    for table, columns in additions.items():
        existing = {
            str(row["name"])
            for row in conn.execute(f"PRAGMA table_info({table})").fetchall()
        }
        for name, column_type in columns:
            if name not in existing:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {column_type}")
    conn.commit()


def memory_id(anchor: str, content: str) -> str:
    return str(uuid.uuid5(_NS, f"{anchor}|{content}"))


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _record_curation_event(
    conn: sqlite3.Connection, record_id: str, action: str, reason: str
) -> None:
    # created_at is passed explicitly rather than relying on this module's DDL
    # default: in an engine-created store (context_memory.engine) the column is
    # NOT NULL with no default, so an insert that omits it fails there.
    conn.execute(
        "INSERT INTO curation_events (record_id, action, reason, created_at) "
        "VALUES (?, ?, ?, ?)",
        (record_id, action, reason, _now_iso()),
    )


def _normalize_name(name: str) -> str:
    return " ".join(name.strip().lower().split())


def entity_id(name: str) -> str:
    return str(uuid.uuid5(_NS, f"entity|{_normalize_name(name)}"))


def _relation_id(subject_id: str, predicate: str, object_id: str) -> str:
    return str(uuid.uuid5(_NS, f"relation|{subject_id}|{predicate.lower().strip()}|{object_id}"))


def _upsert_entity(conn: sqlite3.Connection, name: str, entity_type: str) -> str:
    """Idempotent entity write. Returns the entity id (existing or new)."""
    cleaned = name.strip()
    if not cleaned:
        raise ValueError("Entity name cannot be empty")
    kind = entity_type if entity_type in _ENTITY_TYPES else "other"
    normalized = _normalize_name(cleaned)
    eid = entity_id(cleaned)
    conn.execute(
        """
        INSERT INTO entities (id, name, normalized, entity_type, importance)
        VALUES (?, ?, ?, ?, 1)
        ON CONFLICT (normalized) DO UPDATE SET
            name = excluded.name,
            entity_type = excluded.entity_type,
            last_seen_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
            importance = MIN(3, entities.importance + 1)
        """,
        (eid, cleaned, normalized, kind),
    )
    return eid


def record_memory_graph(
    conn: sqlite3.Connection,
    memory_id: str,
    *,
    entities: list[dict] | None = None,
    relations: list[dict] | None = None,
    refs: list[str] | None = None,
) -> None:
    """Write the entity/relation slice a distilled conversation produced.

    Entities and relations are conversation-level; refs name the entities one
    retained memory is about. Everything is idempotent: repeated imports bump
    strength/last_seen instead of duplicating rows, and a relation is keyed by
    (subject, predicate, object) so the same edge can never appear twice.
    """
    name_to_id: dict[str, str] = {}
    for entry in entities or []:
        if not isinstance(entry, dict):
            continue
        name = entry.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        name_to_id[_normalize_name(name)] = _upsert_entity(
            conn, name, str(entry.get("type") or "other"))

    for entry in relations or []:
        if not isinstance(entry, dict):
            continue
        subject = entry.get("subject")
        predicate = entry.get("predicate")
        object_name = entry.get("object")
        if (
            not isinstance(subject, str) or not subject.strip()
            or not isinstance(predicate, str) or not predicate.strip()
            or not isinstance(object_name, str) or not object_name.strip()
        ):
            continue
        subject_id = name_to_id.get(_normalize_name(subject))
        object_id = name_to_id.get(_normalize_name(object_name))
        if not subject_id or not object_id:
            # A relation may name an entity the extractor did not list; create
            # a typed 'other' node rather than silently dropping the edge.
            subject_id = subject_id or _upsert_entity(conn, subject, "other")
            object_id = object_id or _upsert_entity(conn, object_name, "other")
        rid = _relation_id(subject_id, predicate, object_id)
        confidence = entry.get("confidence")
        try:
            confidence = float(confidence) if confidence is not None else 1.0
        except (TypeError, ValueError):
            confidence = 1.0
        conn.execute(
            """
            INSERT INTO memory_relations
                (id, subject_id, predicate, object_id, confidence)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (subject_id, predicate, object_id) DO UPDATE SET
                strength = strength + 1,
                confidence = MAX(confidence, excluded.confidence),
                last_seen_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            """,
            (rid, subject_id, predicate.strip().lower(), object_id, confidence),
        )

    for name in refs or []:
        if not isinstance(name, str) or not name.strip():
            continue
        eid = name_to_id.get(_normalize_name(name))
        if not eid:
            eid = _upsert_entity(conn, name, "other")
        conn.execute(
            "INSERT OR IGNORE INTO memory_entity_links (memory_id, entity_id, role) VALUES (?, ?, ?)",
            (memory_id, eid, "mentions"),
        )


def existing_contents(conn: sqlite3.Connection) -> list[tuple[str, str]]:
    """(id, content) of all non-rejected memories, for in-process dedupe."""
    return [
        (r["id"], r["content"])
        for r in conn.execute("SELECT id, content FROM memories WHERE status != 'rejected'")
    ]


def list_memories(
    conn: sqlite3.Connection,
    *,
    job_id: str | None = None,
    include_superseded: bool = False,
) -> list[dict]:
    """Structured memory rows, optionally filtered to one import job.

    ``kind`` and ``job_id`` live inside the metadata JSON blob written by the
    distill pipeline; every other field is a first-class column. Superseded
    facts stay in the database (auditable) but are hidden from the owner view
    by default — the recall engine already excludes them via status.
    """
    sql = (
        "SELECT id, content, scope, actor_id, source_type, source_anchor, "
        "importance, status, observed_at, valid_from, valid_to, "
        "retrieval_count, created_at, updated_at, last_retrieved_at, "
        "sensitivity, metadata FROM memories"
    )
    where: list[str] = []
    params: list[object] = []
    if not include_superseded:
        where.append("status != 'superseded'")
    if job_id:
        where.append("json_extract(metadata, '$.job_id') = ?")
        params.append(job_id)
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY importance DESC, observed_at DESC"
    rows: list[dict] = []
    for record in conn.execute(sql, params):
        try:
            meta = json.loads(record["metadata"] or "{}")
        except (TypeError, ValueError):
            meta = {}
        if not isinstance(meta, dict):
            meta = {}
        rows.append({
            "id": record["id"],
            "content": record["content"],
            "scope": record["scope"],
            "actor_id": record["actor_id"],
            "source_type": record["source_type"],
            "source_anchor": record["source_anchor"],
            "importance": record["importance"],
            "status": record["status"],
            "observed_at": record["observed_at"] or None,
            "valid_from": record["valid_from"] or None,
            "valid_to": record["valid_to"] or None,
            "retrieval_count": record["retrieval_count"],
            "created_at": record["created_at"] or None,
            "updated_at": record["updated_at"] or None,
            "last_retrieved_at": record["last_retrieved_at"] or None,
            "sensitivity": record["sensitivity"],
            "kind": meta.get("kind", "other"),
            "job_id": meta.get("job_id"),
            "metadata": meta,
        })
    return rows


def unsynced_memories(conn: sqlite3.Connection, min_importance: int = 3) -> list[dict]:
    """Approved memories not yet synced into Hermes' working memory file.

    ``synced_to_memory`` lives in the metadata JSON so the marker travels with
    the row; a re-import of the same archive never appends the same fact twice.
    Only memories at or above ``min_importance`` sync, so Hermes' working
    memory stays a curated digest instead of a full archive dump.
    """
    rows = conn.execute(
        "SELECT id, content FROM memories "
        "WHERE status = 'approved' AND importance >= ? "
        "AND (json_extract(metadata, '$.synced_to_memory') IS NOT TRUE OR metadata IS NULL OR metadata = '') "
        "ORDER BY observed_at ASC",
        (min_importance,),
    ).fetchall()
    return [{"id": str(r["id"]), "content": str(r["content"])} for r in rows]


def mark_memories_synced(conn: sqlite3.Connection, memory_ids: list[str]) -> None:
    """Flag rows as synced to Hermes' working memory, with an audit trail."""
    for memory_id in memory_ids:
        row = conn.execute(
            "SELECT metadata FROM memories WHERE id = ?",
            (memory_id,),
        ).fetchone()
        if not row:
            continue
        try:
            meta = json.loads(row["metadata"] or "{}")
            if not isinstance(meta, dict):
                meta = {}
        except (TypeError, ValueError):
            meta = {}
        meta["synced_to_memory"] = True
        conn.execute(
            "UPDATE memories SET metadata = ? WHERE id = ?",
            (json.dumps(meta), memory_id),
        )
        _record_curation_event(conn, memory_id, "synced_to_memory", "distill_sync")
    conn.commit()


def memory_index(
    conn: sqlite3.Connection,
    *,
    sample_limit: int = 8,
) -> dict:
    """A compact, on-demand index of the distilled store.

    The index is meant to live in a small file next to the database (never in
    Hermes' per-turn MEMORY.md): the agent reads it when it needs to know what
    distilled facts exist, then searches memory.db / archive.db for details.
    """
    kinds = ("fact", "preference", "decision", "project", "other")
    stats = {kind: 0 for kind in kinds}
    highlights: list[dict] = []
    total = 0
    rows = conn.execute(
        "SELECT content, importance, metadata, observed_at FROM memories "
        "WHERE status = 'approved' ORDER BY importance DESC, observed_at DESC"
    ).fetchall()
    for row in rows:
        total += 1
        try:
            meta = json.loads(row["metadata"] or "{}")
        except (TypeError, ValueError):
            meta = {}
        kind = meta.get("kind") if isinstance(meta.get("kind"), str) and meta.get("kind") in kinds else "other"
        stats[kind] += 1
        if len(highlights) < sample_limit:
            highlights.append({
                "content": row["content"],
                "importance": row["importance"],
                "kind": kind,
                "observed_at": row["observed_at"] or None,
            })
    return {"total": total, "stats": stats, "highlights": highlights}


def render_memory_index(index: dict, *, generated_at: str) -> str:
    """Render the index dict as the DISTILLED-INDEX.md file body."""
    lines = [
        "# Distilled Memory Index",
        "",
        f"Generated: {generated_at}",
        "",
        f"**{index['total']} distilled memories** (from imported AI-chat archives)",
        "",
        "## By kind",
        "",
    ]
    for kind, count in index["stats"].items():
        lines.append(f"- {kind}: {count}")
    lines += ["", "## Highlights (top importance)", ""]
    for item in index["highlights"]:
        stars = "★" * int(item["importance"] or 0)
        lines.append(f"- [{item['kind']} {stars}] {item['content']}")
    lines += [
        "",
        "## Search",
        "",
        "```bash",
        "python3 -m personal_import search --data-dir /opt/data/knowyourself <query>",
        "```",
        "",
        "Details live in memory.db (facts) and archive.db (raw conversations); "
        "search those when the user asks about their history.",
        "",
    ]
    return "\n".join(lines)


def upsert_memory(conn: sqlite3.Connection, record: dict) -> bool:
    """Idempotent insert. Returns True if a new row was written."""
    mid = memory_id(record["source_anchor"], record["content"])
    row = conn.execute("SELECT id FROM memories WHERE id = ?", (mid,)).fetchone()
    if row:
        return False
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    conn.execute(
        """
        INSERT INTO memories (id, content, scope, actor_id, source_type, source_anchor,
                              authority, importance, status, observed_at, sensitivity,
                              metadata, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (mid, record["content"], record["scope"], record["actor_id"],
         record["source_type"], record["source_anchor"], record.get("authority", 1),
         record.get("importance", 1), record["status"], record.get("observed_at") or "",
         record.get("sensitivity", "none"), json.dumps(record.get("metadata") or {}),
         now, now),
    )
    _record_curation_event(
        conn, mid, record["status"], record.get("reason") or "personal_import"
    )
    return True


def update_memory(
    conn: sqlite3.Connection,
    memory_id: str,
    *,
    content: str | None = None,
    kind: str | None = None,
    importance: int | None = None,
    status: str | None = None,
) -> dict | None:
    """Owner edit: content, kind (stored in metadata), importance, or status
    (hide/unhide — 'hidden' hides from the approved list, 'approved' restores).

    Returns the updated summary row, or None when the id is unknown.
    Every change writes a curation_events row so edits stay auditable.
    """
    row = conn.execute(
        "SELECT id, content, importance, status, metadata FROM memories WHERE id = ?",
        (memory_id,),
    ).fetchone()
    if not row:
        return None
    meta: dict = {}
    try:
        parsed = json.loads(row["metadata"] or "{}")
        if isinstance(parsed, dict):
            meta = parsed
    except (TypeError, ValueError):
        meta = {}
    if kind is not None:
        meta["kind"] = kind
    new_content = content if content is not None else row["content"]
    new_status = status if status is not None else row["status"]
    try:
        new_importance = int(row["importance"] or 0) if importance is None else int(importance)
    except (TypeError, ValueError):
        new_importance = 1
    new_importance = max(0, min(3, new_importance))
    conn.execute(
        "UPDATE memories SET content = ?, importance = ?, status = ?, metadata = ? WHERE id = ?",
        (new_content, new_importance, new_status, json.dumps(meta), memory_id),
    )
    # Classify by the explicit status argument, not the resulting row status:
    # an edit that leaves an approved row approved is "edited", not "unhidden".
    _record_curation_event(
        conn,
        memory_id,
        "hidden" if status == "hidden" else "unhidden" if status == "approved" else "edited",
        (
            "owner_hide"
            if status == "hidden"
            else "owner_unhide"
            if status == "approved"
            else f"owner_edit kind={meta.get('kind', 'keep')} importance={new_importance}"
        ),
    )
    conn.commit()
    return {
        "id": memory_id,
        "content": new_content,
        "importance": new_importance,
        "kind": meta.get("kind", "other"),
        "status": new_status,
    }


def delete_memory(conn: sqlite3.Connection, memory_id: str) -> dict | None:
    """Soft-delete: mark the row rejected so it disappears from the approved
    list and never resurfaces through future dedupe. The row and its curation
    trail stay in the database for auditability.
    """
    row = conn.execute(
        "SELECT id FROM memories WHERE id = ? AND status != 'rejected'",
        (memory_id,),
    ).fetchone()
    if not row:
        return None
    conn.execute(
        "UPDATE memories SET status = 'rejected' WHERE id = ?",
        (memory_id,),
    )
    _record_curation_event(conn, memory_id, "rejected", "owner_delete")
    conn.commit()
    return {"id": memory_id, "deleted": True}


def mark_superseded(
    conn: sqlite3.Connection,
    memory_id: str,
    *,
    valid_to: str,
    superseded_by: str,
    reason: str,
) -> dict | None:
    """Mark an old fact as superseded by a newer one (Zep-style validity).

    The old row is never deleted: status flips to ``superseded`` (hidden from
    the owner view and from recall), ``valid_to`` records when the fact stopped
    being current, and the audit trail keeps the full history. The recall
    engine's lifecycle filter already excludes superseded/expired rows.
    """
    row = conn.execute(
        "SELECT id, metadata FROM memories WHERE id = ? AND status = 'approved'",
        (memory_id,),
    ).fetchone()
    if not row:
        return None
    meta: dict = {}
    try:
        parsed = json.loads(row["metadata"] or "{}")
        if isinstance(parsed, dict):
            meta = parsed
    except (TypeError, ValueError):
        meta = {}
    meta["superseded_by"] = superseded_by
    meta["superseded_at"] = valid_to
    conn.execute(
        "UPDATE memories SET status = 'superseded', valid_to = ?, metadata = ? WHERE id = ?",
        (valid_to, json.dumps(meta), memory_id),
    )
    _record_curation_event(
        conn, memory_id, "superseded", reason or f"superseded_by_{superseded_by}"
    )
    conn.commit()
    return {"id": memory_id, "status": "superseded", "valid_to": valid_to}


def backfill_observed_at(
    conn: sqlite3.Connection,
    archive_conn: sqlite3.Connection,
) -> dict:
    """Stamp observed_at on distilled memories from their source conversation.

    Early distill runs never wrote observed_at (all rows are empty). The
    source anchor carries the conversation id (``archive://<conv_id>``), and
    archive.db keeps per-conversation started_at/ended_at, so the real
    observation time can be recovered without re-distilling anything.
    """
    rows = conn.execute(
        "SELECT id, source_anchor FROM memories "
        "WHERE status != 'rejected' AND (observed_at IS NULL OR observed_at = '')"
    ).fetchall()
    updated = 0
    missing = 0
    seen: dict[str, tuple[str, str]] = {}
    for row in rows:
        anchor = str(row["source_anchor"] or "")
        if not anchor.startswith("archive://"):
            missing += 1
            continue
        conv_id = anchor[len("archive://"):].split("#", 1)[0]
        times = seen.get(conv_id)
        if times is None:
            conv = archive_conn.execute(
                "SELECT started_at, ended_at FROM conversations WHERE id = ?",
                (conv_id,),
            ).fetchone()
            times = (
                str(conv["started_at"]) if conv and conv["started_at"] else "",
                str(conv["ended_at"]) if conv and conv["ended_at"] else "",
            )
            seen[conv_id] = times
        stamp = times[0] or times[1]
        if not stamp:
            missing += 1
            continue
        conn.execute("UPDATE memories SET observed_at = ? WHERE id = ?", (stamp, row["id"]))
        updated += 1
    conn.commit()
    return {"updated": updated, "still_missing": missing}


def merge_usage_stats(
    conn: sqlite3.Connection,
    source_conn: sqlite3.Connection,
) -> dict:
    """Fold retrieval usage from a legacy plugin store into the unified store.

    The old per-turn recall DB kept its own copies with real retrieval
    counters; after unification those counters should not start at zero. Rows
    are matched on exact content (the legacy store was seeded from this one),
    and only strictly larger counters win.
    """
    merged = 0
    for row in source_conn.execute(
        "SELECT content, retrieval_count, last_retrieved_at FROM memories "
        "WHERE retrieval_count > 0"
    ):
        target = conn.execute(
            "SELECT id, retrieval_count, last_retrieved_at FROM memories WHERE content = ?",
            (row["content"],),
        ).fetchone()
        if not target:
            continue
        count = int(row["retrieval_count"] or 0)
        if count <= int(target["retrieval_count"] or 0):
            continue
        last = row["last_retrieved_at"] or target["last_retrieved_at"]
        conn.execute(
            "UPDATE memories SET retrieval_count = ?, last_retrieved_at = ? WHERE id = ?",
            (count, last, target["id"]),
        )
        merged += 1
    conn.commit()
    return {"merged": merged}


def graph_snapshot(
    conn: sqlite3.Connection,
    *,
    entity_limit: int = 300,
    relation_limit: int = 800,
    memory_limit: int = 400,
) -> dict:
    """The entity-relation view for the Memory page graph.

    Entities carry their link counts (how many memories mention them) and
    degree (how many relations touch them) so the frontend can size nodes;
    each entity also carries the ids of its linked memories so a click can
    open the facts behind it. Relations are deduped by (subject, predicate,
    object) with observation strength.
    """
    entities: list[dict] = []
    for row in conn.execute(
        """
        SELECT e.id, e.name, e.entity_type, e.importance,
               (SELECT COUNT(*) FROM memory_entity_links l WHERE l.entity_id = e.id) AS memory_count,
               (SELECT COUNT(*) FROM memory_relations r
                 WHERE r.subject_id = e.id OR r.object_id = e.id) AS degree,
               (SELECT group_concat(l2.memory_id) FROM memory_entity_links l2
                 WHERE l2.entity_id = e.id) AS memory_ids
        FROM entities e
        ORDER BY e.importance DESC, degree DESC
        LIMIT ?
        """,
        (entity_limit,),
    ):
        ids = [value for value in (row["memory_ids"] or "").split(",") if value]
        entities.append({
            "id": row["id"],
            "name": row["name"],
            "type": row["entity_type"],
            "importance": row["importance"],
            "memoryCount": row["memory_count"] or 0,
            "degree": row["degree"] or 0,
            "memoryIds": ids,
        })

    # Relations must not dangle: entity_limit can cut off entities that a
    # relation references, and a graph with edges pointing at missing nodes
    # crashes the frontend force layout. Filter to both-endpoint-present rows.
    visible_ids = {entity["id"] for entity in entities}
    relations: list[dict] = []
    for row in conn.execute(
        """
        SELECT r.id, r.predicate, r.strength, r.confidence,
               s.name AS subject_name, s.id AS subject_id,
               o.name AS object_name, o.id AS object_id
        FROM memory_relations r
        JOIN entities s ON s.id = r.subject_id
        JOIN entities o ON o.id = r.object_id
        ORDER BY r.strength DESC, r.last_seen_at DESC
        LIMIT ?
        """,
        (relation_limit * 4,),
    ):
        if row["subject_id"] not in visible_ids or row["object_id"] not in visible_ids:
            continue
        relations.append({
            "id": row["id"],
            "subject": row["subject_name"],
            "subjectId": row["subject_id"],
            "predicate": row["predicate"],
            "object": row["object_name"],
            "objectId": row["object_id"],
            "strength": row["strength"],
            "confidence": row["confidence"],
        })
        if len(relations) >= relation_limit:
            break

    memories = [{
        "id": record["id"],
        "content": record["content"],
        "kind": record["kind"],
        "importance": record["importance"],
    } for record in list_memories(conn)[:memory_limit]]

    return {"entities": entities, "relations": relations, "memories": memories}
