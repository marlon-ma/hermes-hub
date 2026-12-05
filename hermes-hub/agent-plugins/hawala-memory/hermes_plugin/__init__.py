"""Hawala local context-memory engine for Hermes.

It preserves Hermes' built-in ContextCompressor and adds a fail-closed,
local-only pre-request recall block. It never auto-ingests chat turns.
"""

from __future__ import annotations

import copy
import logging
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

_PLUGIN_ROOT = Path(__file__).resolve().parent
if str(_PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_ROOT))

from agent.context_compressor import ContextCompressor

from context_memory.autonomous import AutonomousMemoryPipeline, read_session_transcript
from context_memory.engine import ContextMemoryStore
from context_memory.selector import ContextSelector, SessionScopeResolver

logger = logging.getLogger(__name__)


class HawalaMemoryContextEngine(ContextCompressor):
    @property
    def name(self) -> str:
        return "hawala-memory"

    def __init__(self) -> None:
        # Agent init calls update_model() with the actual model/context after load.
        # Preserve the host's compression behaviour; this plugin adds selection,
        # it must not silently replace the operator's compaction policy.
        try:
            from hermes_cli.config import load_config
            compression = (load_config() or {}).get("compression") or {}
        except Exception:
            compression = {}
        super().__init__(
            model="context-memory-bootstrap",
            threshold_percent=float(compression.get("threshold", 0.50)),
            protect_first_n=int(compression.get("protect_first_n", 3)),
            protect_last_n=int(compression.get("protect_last_n", 20)),
            summary_target_ratio=float(compression.get("target_ratio", 0.20)),
            quiet_mode=True,
            abort_on_summary_failure=bool(compression.get("abort_on_summary_failure", False)),
            threshold_tokens_cap=compression.get("threshold_tokens"),
            proactive_prune_tokens=int(compression.get("proactive_prune_tokens", 0) or 0),
            proactive_prune_min_result_chars=int(compression.get("proactive_prune_min_result_chars", 8000) or 8000),
            proactive_prune_min_reclaim_tokens=int(compression.get("proactive_prune_min_reclaim_tokens", 4096) or 4096),
        )
        root = Path(os.environ.get("HERMES_HOME", "/opt/data"))
        # Unified store: personal runtimes keep their distilled memories at
        # /opt/data/knowyourself/memory.db (written by personal_import, read
        # by this engine and the Memory page). Company/standalone runtimes
        # have no knowyourself dir and keep the legacy context-memory path.
        # An explicit env var always wins.
        env_db = os.environ.get("HAWALA_CONTEXT_MEMORY_DB", "").strip()
        if env_db:
            memory_db = Path(env_db)
        else:
            distilled = root / "knowyourself" / "memory.db"
            memory_db = distilled if distilled.exists() else root / "context-memory" / "memory.db"
        state_db = Path(os.environ.get("HAWALA_STATE_DB", root / "state.db"))
        self._memory_db_path = memory_db
        self._state_db_path = state_db
        self._store = ContextMemoryStore(memory_db)
        # Single-tenant personal runtimes bind their actor explicitly, via
        # HAWALA_CONTEXT_ACTOR_ID or `context.actor_id` in config.yaml. Shared
        # runtimes leave it unset and stay fail-closed on session identity.
        default_actor = os.environ.get("HAWALA_CONTEXT_ACTOR_ID", "")
        if not default_actor:
            try:
                from hermes_cli.config import load_config
                default_actor = str(
                    ((load_config() or {}).get("context") or {}).get("actor_id") or ""
                )
            except Exception:
                default_actor = ""
        if not default_actor:
            # Single-tenant self-heal: a personal runtime's distilled store
            # belongs to exactly one human, so its sole non-null actor_id IS
            # the binding. Multi-actor stores (company) stay fail-closed.
            try:
                probe = ContextMemoryStore(memory_db)
                actors = [
                    str(row[0])
                    for row in probe._conn.execute(
                        "SELECT DISTINCT actor_id FROM memories "
                        "WHERE actor_id IS NOT NULL AND actor_id <> ''"
                    ).fetchall()
                ]
                probe.close()
                if len(actors) == 1:
                    default_actor = actors[0]
            except Exception:
                default_actor = ""
        self._selector = ContextSelector(
            self._store,
            SessionScopeResolver(state_db, default_actor_id=default_actor),
        )
        self._active_session_id = ""
        self.emit_automatic_compaction_status = False

    def __deepcopy__(self, memo: dict[int, Any]) -> "HawalaMemoryContextEngine":
        # SQLite connections cannot be copied. Reopen a clean local connection.
        clone = type(self)()
        for key, value in self.__dict__.items():
            if key not in {"_store", "_selector"}:
                setattr(clone, key, copy.deepcopy(value, memo))
        return clone

    def on_session_start(self, session_id: str, **kwargs: Any) -> None:
        self._active_session_id = session_id
        super().on_session_start(session_id, **kwargs)

    def on_session_end(self, session_id: str, messages: list[dict[str, Any]]) -> None:
        try:
            self._store.close()
        finally:
            super().on_session_end(session_id, messages)

    def select_context(
        self,
        request_messages: list[dict[str, Any]],
        *,
        conversation_messages: list[dict[str, Any]] | None = None,
        incoming_message: dict[str, Any] | None = None,
        budget_tokens: int = 0,
    ) -> list[dict[str, Any]] | None:
        if not self._active_session_id or not incoming_message:
            return None
        content = incoming_message.get("content", "")
        if not isinstance(content, str) or not content.strip():
            return None
        # Bound the injected character budget independently of provider context.
        self._selector.budget_chars = min(2_400, max(600, (budget_tokens or 12_000) // 8))
        selected = self._selector.select(
            request_messages, session_id=self._active_session_id, query=content,
        )
        return None if selected == request_messages else selected



class AutonomousMemoryRunner:
    """Finalize-hook adapter. Work runs off the gateway request path."""

    def __init__(self, llm: Any, *, memory_db: Path, state_db: Path) -> None:
        self._llm = llm
        self._memory_db = memory_db
        self._state_db = state_db
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="hawala-memory")
        self._pending: set[str] = set()
        self._lock = threading.Lock()

    def enqueue(self, **kwargs: Any) -> None:
        session_id = str(kwargs.get("session_id") or "")
        if not session_id:
            return
        with self._lock:
            if session_id in self._pending:
                return
            self._pending.add(session_id)
        self._executor.submit(self._run, session_id)

    def _run(self, session_id: str) -> None:
        try:
            scope = SessionScopeResolver(self._state_db)(session_id)
            if not scope or not scope.get("actor_id"):
                return
            transcript = read_session_transcript(str(self._state_db), session_id)
            if not transcript:
                return
            store = ContextMemoryStore(self._memory_db)
            try:
                results = AutonomousMemoryPipeline(store, self._llm).process(
                    transcript=transcript, session_id=session_id, scope=scope,
                )
                logger.info(
                    "hawala-memory autonomous curation session=%s decisions=%s",
                    session_id, [result.decision for result in results],
                )
            finally:
                store.close()
        except Exception:
            # Never log transcripts or candidate contents into gateway logs.
            logger.warning("hawala-memory autonomous curation failed session=%s", session_id, exc_info=True)
        finally:
            with self._lock:
                self._pending.discard(session_id)


def register(ctx: Any) -> None:
    engine = HawalaMemoryContextEngine()
    ctx.register_context_engine(engine)
    # Host-owned LLM: no provider/model override and no copied credentials.
    ctx.register_hook(
        "on_session_finalize",
        AutonomousMemoryRunner(
            ctx.llm, memory_db=engine._memory_db_path, state_db=engine._state_db_path,
        ).enqueue,
    )
