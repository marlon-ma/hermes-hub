"""Hawala Jev decision layer for Hermes.

Registers two explicit tools (`jev_decide`, `jev_route`) and, when configured,
a `pre_tool_call` gate that escalates consequential calls to the host's own
approval gate. The plugin holds no credential: transport and bearer are
resolved on every call through Hermes' secret scope, so a multiplexed profile
never reads another profile's keys, and a runtime without any decision
credential simply does not expose the tools.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import Any

_HERE = Path(__file__).resolve().parent
for _candidate in (_HERE, _HERE.parent):
    if (_candidate / "jev_decisions").is_dir():
        if str(_candidate) not in sys.path:
            sys.path.insert(0, str(_candidate))
        break

from jev_decisions.client import JevClient, JevError, Transport, resolve_transport  # noqa: E402
from jev_decisions.gate import DEFAULT_GATE_TOOLS, GATE_MODES, ToolGate  # noqa: E402
from jev_decisions.receipts import ReceiptLog  # noqa: E402
from jev_decisions.tools import DECIDE_SCHEMA, ROUTE_SCHEMA, DecisionTools  # noqa: E402

logger = logging.getLogger(__name__)


def read_secret(name: str) -> str:
    """Host secret scope first (multiplexed profiles), process env otherwise."""
    try:
        from agent.secret_scope import get_secret  # type: ignore[import-not-found]
    except Exception:
        return os.environ.get(name, "") or ""
    try:
        return get_secret(name, "") or ""
    except Exception:
        # UnscopedSecretError outside a turn, or any host-side surprise: treat
        # as absent rather than reading a scope we were not handed.
        return ""


def _setting(ctx: Any, key: str, default: Any) -> Any:
    getter = getattr(ctx, "get_config", None)
    if getter is None:
        return default
    try:
        value = getter(key, default)
    except Exception:
        return default
    return default if value is None else value


class Settings:
    def __init__(self, ctx: Any) -> None:
        self.model = str(_setting(ctx, "model", "jev-latest") or "jev-latest")
        self.endpoint = str(_setting(ctx, "endpoint", "") or "")
        self.timeout_seconds = _float(_setting(ctx, "timeout_seconds", 8.0), 8.0)
        self.review_threshold = min(1.0, max(0.0, _float(_setting(ctx, "review_threshold", 0.6), 0.6)))
        mode = str(_setting(ctx, "gate_mode", "off") or "off").strip().lower()
        self.gate_mode = mode if mode in GATE_MODES else "off"
        tools = _setting(ctx, "gate_tools", list(DEFAULT_GATE_TOOLS))
        self.gate_tools = tuple(str(name) for name in tools) if isinstance(tools, (list, tuple)) else DEFAULT_GATE_TOOLS
        self.gate_threshold = _float(_setting(ctx, "gate_threshold", 0.8), 0.8)
        self.gate_timeout_seconds = _float(_setting(ctx, "gate_timeout_seconds", 3.0), 3.0)


def _float(value: Any, default: float) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


class PluginRuntime:
    def __init__(self, settings: Settings, *, receipts: ReceiptLog | None = None) -> None:
        self.settings = settings
        self.receipts = receipts or ReceiptLog()
        self.tools = DecisionTools(
            lambda: self.client(self.settings.timeout_seconds),
            review_threshold=settings.review_threshold,
            receipts=self.receipts,
        )
        self.gate = ToolGate(
            lambda: self.client(self.settings.gate_timeout_seconds, retries=0),
            mode=settings.gate_mode,
            tools=settings.gate_tools,
            threshold=settings.gate_threshold,
            receipts=self.receipts,
        )

    def transport(self) -> Transport | None:
        return resolve_transport(read_secret, endpoint_override=self.settings.endpoint)

    def available(self) -> bool:
        try:
            return self.transport() is not None
        except Exception:
            return False

    def client(self, timeout: float, *, retries: int = 1) -> JevClient | None:
        transport = self.transport()
        if transport is None:
            return None
        try:
            return JevClient(transport, model=self.settings.model, timeout_seconds=timeout, max_retries=retries)
        except JevError:
            logger.warning("hawala-jev: decision endpoint misconfigured; tools unavailable")
            return None


def register(ctx: Any) -> None:
    settings = Settings(ctx)
    runtime = PluginRuntime(settings)
    for schema, handler in ((DECIDE_SCHEMA, runtime.tools.decide), (ROUTE_SCHEMA, runtime.tools.route)):
        ctx.register_tool(
            name=schema["name"],
            toolset="jev",
            schema=schema,
            handler=handler,
            check_fn=runtime.available,
            description=schema["description"],
        )
    if settings.gate_mode != "off":
        ctx.register_hook("pre_tool_call", runtime.gate)
