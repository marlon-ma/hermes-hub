"""Hermes-facing selection helpers with fail-closed scope resolution."""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any, Callable, Mapping

from .engine import ContextMemoryStore


class SessionScopeResolver:
    """Resolve trusted scope from Hermes' session DB, never message content.

    `default_actor_id` exists for single-tenant runtimes only — a personal
    runtime container serves exactly one human, but its sessions may carry no
    `user_id` (the identity is the container itself, established at
    provisioning). Supplying it declares that binding explicitly; it is never
    inferred. Leave it unset for any runtime that more than one person can
    reach, so scope resolution stays fail-closed.
    """

    def __init__(self, state_db: Path | str, *, default_actor_id: str | None = None):
        self.state_db = Path(state_db)
        self.default_actor_id = (default_actor_id or "").strip() or None

    def __call__(self, session_id: str) -> dict[str, str] | None:
        if not session_id or not self.state_db.exists():
            return self._fallback()
        connection = sqlite3.connect(f"file:{self.state_db}?mode=ro", uri=True)
        connection.row_factory = sqlite3.Row
        try:
            row = connection.execute(
                "SELECT user_id, thread_id, cwd FROM sessions WHERE id = ?", (session_id,)
            ).fetchone()
        finally:
            connection.close()
        if row is None or not row["user_id"]:
            return self._fallback()
        scope = {"actor_id": str(row["user_id"])}
        if row["thread_id"]:
            scope["thread_id"] = str(row["thread_id"])
        # A project ID is deliberately omitted until a reviewed mapper exists.
        # cwd is not an access boundary and must never be treated as one.
        return scope

    def _fallback(self) -> dict[str, str] | None:
        # No thread_id: an unidentified session gets actor-scoped memories only.
        return {"actor_id": self.default_actor_id} if self.default_actor_id else None


class ContextSelector:
    """Inject eligible local context into a single provider request only."""

    def __init__(
        self,
        store: ContextMemoryStore,
        resolver: Callable[[str], Mapping[str, str] | None],
        *,
        budget_chars: int = 2_400,
    ) -> None:
        self.store = store
        self.resolver = resolver
        self.budget_chars = budget_chars

    def select(
        self,
        request_messages: list[dict[str, Any]],
        *,
        session_id: str,
        query: str,
    ) -> list[dict[str, Any]]:
        scope = self.resolver(session_id)
        actor_id = scope.get("actor_id") if scope else None
        if not actor_id or not query.strip():
            return request_messages
        selection = self.store.select_for_context(
            query,
            actor_id=actor_id,
            thread_id=scope.get("thread_id"),
            project_id=scope.get("project_id"),
            budget_chars=self.budget_chars,
        )
        if not selection.rendered:
            return request_messages
        result = [message.copy() for message in request_messages]
        insert_at = 0
        while insert_at < len(result) and result[insert_at].get("role") == "system":
            insert_at += 1
        result.insert(insert_at, {"role": "system", "content": selection.rendered})
        return result
