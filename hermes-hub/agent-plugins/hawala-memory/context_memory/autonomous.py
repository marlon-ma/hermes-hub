"""Autonomous two-agent memory lifecycle.

The extractor may propose structured facts. The curator independently enforces
scope, sensitivity, durability, and audit policy before anything is eligible
for recall. No human modal is in the hot path.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, replace
from typing import Any, Protocol

from .engine import ContextMemoryStore, MemoryRecord, MemoryScope, MemoryStatus, SourceType


@dataclass(frozen=True)
class ExtractedCandidate:
    content: str
    scope: MemoryScope
    source_anchor: str
    actor_id: str | None = None
    project_id: str | None = None
    thread_id: str | None = None
    durability: float = 0.0
    confidence: float = 0.0
    importance: int = 1


@dataclass(frozen=True)
class CurationResult:
    decision: str
    record: MemoryRecord
    reason: str


class MemoryCurator:
    """Independent deterministic gate after AI extraction.

    Scoped working memories can be promoted without people in the loop.
    A private conversation can never be automatically broadened to company
    scope; that is an access-boundary decision, not a relevance judgment.
    """

    _SENSITIVE_TERMS = frozenset({
        "kyc", "passport", "identity document", "wallet address", "bank account",
        "card number", "payment card", "seed phrase", "private key", "ssn",
    })
    _AUTO_SCOPES = frozenset({MemoryScope.ACTOR, MemoryScope.THREAD, MemoryScope.PROJECT})
    _MIN_CONFIDENCE = 0.80
    _MIN_DURABILITY = 0.75

    def __init__(self, store: ContextMemoryStore) -> None:
        self.store = store

    def curate(self, candidate: ExtractedCandidate) -> CurationResult:
        reason, status, decision = self._decision(candidate)
        record = MemoryRecord.new(
            content=candidate.content,
            scope=candidate.scope,
            actor_id=candidate.actor_id,
            project_id=candidate.project_id,
            thread_id=candidate.thread_id,
            source_type=SourceType.SESSION_SUMMARY,
            source_anchor=candidate.source_anchor,
            authority=1,
            importance=candidate.importance,
            status=status,
            sensitivity="restricted" if decision == "rejected" else "normal",
            metadata=json.dumps({
                "curated_by": "memory-curator-v1",
                "extractor_confidence": candidate.confidence,
                "durability": candidate.durability,
                "automated": True,
            }, separators=(",", ":")),
        )
        self.store.upsert(record)
        self.store.record_curation_event(record.id, action=decision, reason=reason)
        return CurationResult(decision=decision, record=record, reason=reason)

    def _decision(self, candidate: ExtractedCandidate) -> tuple[str, MemoryStatus, str]:
        content = candidate.content.casefold()
        if not candidate.content.strip() or not candidate.source_anchor:
            return "missing content or source anchor", MemoryStatus.REJECTED, "rejected"
        if any(term in content for term in self._SENSITIVE_TERMS):
            return "sensitive-content policy", MemoryStatus.REJECTED, "rejected"
        if candidate.scope is MemoryScope.COMPANY:
            return "company scope is never auto-promoted from a session", MemoryStatus.CANDIDATE, "held"
        if candidate.scope not in self._AUTO_SCOPES:
            return "unsupported scope", MemoryStatus.REJECTED, "rejected"
        if candidate.scope is MemoryScope.ACTOR and not candidate.actor_id:
            return "actor scope lacks immutable actor id", MemoryStatus.REJECTED, "rejected"
        if candidate.scope is MemoryScope.THREAD and not candidate.thread_id:
            return "thread scope lacks trusted thread id", MemoryStatus.REJECTED, "rejected"
        if candidate.scope is MemoryScope.PROJECT and not candidate.project_id:
            return "project scope lacks trusted project id", MemoryStatus.REJECTED, "rejected"
        if candidate.confidence < self._MIN_CONFIDENCE or candidate.durability < self._MIN_DURABILITY:
            return "below automated retention threshold", MemoryStatus.REJECTED, "rejected"
        return "safe scoped memory", MemoryStatus.APPROVED, "promoted"


class StructuredLlm(Protocol):
    def complete_structured(self, **kwargs: Any) -> Any: ...


class AutonomousMemoryPipeline:
    """Two independent host-LLM passes plus a non-bypassable policy gate."""

    _EXTRACT_INSTRUCTIONS = """Extract only stable, reusable work-memory candidates from this session and write a concise TL;DR. Return JSON {\"tldr\": str, \"candidates\": [{\"content\": str, \"scope\": \"actor\"|\"thread\"|\"project\", \"durability\": 0..1, \"confidence\": 0..1, \"importance\": 0..3}]}. TL;DR must be <= 800 characters and must not contain credentials, customer identity, payments, KYC, wallet data, or secrets. Never emit company scope or one-off status. Return an empty candidates array when uncertain."""
    _CURATE_INSTRUCTIONS = """You are an independent memory curator. Given numbered candidates, return JSON {\"reviews\": [{\"index\": int, \"retain\": bool, \"durability\": 0..1, \"confidence\": 0..1, \"importance\": 0..3, \"reason\": str}]}. Decide whether each is stable reusable scoped work memory. Do not change scope or invent facts. Prefer discard when uncertain."""

    def __init__(self, store: ContextMemoryStore, llm: StructuredLlm) -> None:
        self.store = store
        self.llm = llm
        self.curator = MemoryCurator(store)

    def process(self, *, transcript: str, session_id: str, scope: dict[str, str]) -> list[CurationResult]:
        actor_id = scope.get("actor_id")
        if not actor_id or not transcript.strip():
            return []
        extracted = self.llm.complete_structured(
            instructions=self._EXTRACT_INSTRUCTIONS,
            input=[{"type": "text", "text": transcript[:12_000]}],
            json_mode=True,
            schema_name="hawala_memory_extractor",
            max_tokens=900,
            timeout=45,
            purpose="memory_extractor",
        ).parsed
        extracted = extracted if isinstance(extracted, dict) else {}
        tldr = extracted.get("tldr")
        if isinstance(tldr, str) and tldr.strip():
            self.store.save_session_summary(
                session_id=session_id, actor_id=actor_id, summary=tldr[:800],
                source_anchor=f"session:{session_id}", project_id=scope.get("project_id"),
                thread_id=scope.get("thread_id"),
            )
        raw_candidates = extracted.get("candidates", [])
        candidates = [
            candidate for raw in raw_candidates[:5]
            if (candidate := self._candidate(raw, session_id=session_id, scope=scope)) is not None
        ] if isinstance(raw_candidates, list) else []
        if not candidates:
            return []
        review_input = json.dumps([
            {"index": index, "content": candidate.content, "scope": candidate.scope.value,
             "durability": candidate.durability, "confidence": candidate.confidence,
             "importance": candidate.importance}
            for index, candidate in enumerate(candidates)
        ], ensure_ascii=False, separators=(",", ":"))
        reviewed_batch = self.llm.complete_structured(
            instructions=self._CURATE_INSTRUCTIONS,
            input=[{"type": "text", "text": review_input}],
            json_mode=True,
            schema_name="hawala_memory_curator",
            max_tokens=700,
            timeout=45,
            purpose="memory_curator",
        ).parsed
        reviews = reviewed_batch.get("reviews", []) if isinstance(reviewed_batch, dict) else []
        review_by_index = {
            review.get("index"): review for review in reviews
            if isinstance(review, dict) and isinstance(review.get("index"), int)
        }
        results: list[CurationResult] = []
        for index, candidate in enumerate(candidates):
            reviewed = review_by_index.get(index, {})
            if not reviewed.get("retain", False):
                candidate = replace(candidate, confidence=0.0, durability=0.0)
            else:
                candidate = replace(
                    candidate,
                    confidence=_score(reviewed.get("confidence"), candidate.confidence),
                    durability=_score(reviewed.get("durability"), candidate.durability),
                    importance=_importance(reviewed.get("importance"), candidate.importance),
                )
            results.append(self.curator.curate(candidate))
        return results

    @staticmethod
    def _candidate(raw: Any, *, session_id: str, scope: dict[str, str]) -> ExtractedCandidate | None:
        if not isinstance(raw, dict) or not isinstance(raw.get("content"), str):
            return None
        try:
            requested = MemoryScope(str(raw.get("scope", "")))
        except ValueError:
            return None
        # The extractor never gets permission to choose identities. Scope IDs
        # always come from trusted session metadata, and company is refused.
        if requested is MemoryScope.COMPANY:
            return None
        return ExtractedCandidate(
            content=raw["content"].strip(), scope=requested,
            actor_id=scope.get("actor_id"), project_id=scope.get("project_id"),
            thread_id=scope.get("thread_id"), source_anchor=f"session:{session_id}",
            durability=_score(raw.get("durability"), 0.0),
            confidence=_score(raw.get("confidence"), 0.0),
            importance=_importance(raw.get("importance"), 1),
        )


def _score(value: Any, default: float) -> float:
    try:
        return max(0.0, min(1.0, float(value)))
    except (TypeError, ValueError):
        return default


def _importance(value: Any, default: int) -> int:
    try:
        return max(0, min(3, int(value)))
    except (TypeError, ValueError):
        return default


def read_session_transcript(state_db: str, session_id: str, *, max_chars: int = 12_000) -> str:
    """Read only current session user/assistant text, bounded and read-only."""
    if not state_db or not session_id or max_chars <= 0:
        return ""
    connection = sqlite3.connect(f"file:{state_db}?mode=ro", uri=True)
    try:
        rows = connection.execute(
            """SELECT role, content FROM messages
               WHERE session_id = ? AND active = 1 AND role IN ('user', 'assistant')
               ORDER BY id DESC""",
            (session_id,),
        ).fetchall()
    finally:
        connection.close()
    lines: list[str] = []
    used = 0
    for role, content in reversed(rows):
        if not isinstance(content, str) or not content.strip():
            continue
        line = f"{role}: {content.strip()}"
        if used + len(line) + 1 > max_chars:
            continue
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)
