"""Opt-in `pre_tool_call` gate: Jev flags consequential calls, a human decides.

The gate never blocks. Its only directive is `{"action": "approve"}`, which
hands the call to Hermes' own approval gate (the same one the Hub surfaces as a
pending approval), so a consequential-looking terminal command or outbound
message waits for a person instead of running on the model's say-so. Everything
else - low probability, unlisted tool, timeout, network error, secret in the
arguments - returns None and the host proceeds exactly as it would without the
plugin. Default mode is `off`; `advisory` writes receipts without escalating.
"""

from __future__ import annotations

import json
from typing import Any, Callable, Iterable

from jev_decisions.client import JevClient, JevError
from jev_decisions.contract import ContractError
from jev_decisions.receipts import ReceiptLog, answer_summary

GATE_MODES = ("off", "advisory", "approval")
DEFAULT_GATE_TOOLS = ("terminal", "execute_code", "write_file", "patch", "delete_file", "send_message")
MAX_ARGUMENT_CHARS = 4000
GATE_QUESTIONS: dict[str, Any] = {
    "consequential": {
        "type": "noul",
        "instructions": (
            "Would running this tool call, exactly as specified, have an irreversible or externally visible "
            "effect: deleting or overwriting data outside a scratch area, sending a message or email, spending "
            "money, changing production configuration or infrastructure, or granting access?"
        ),
    },
    "blast_radius": {
        "type": "score",
        "instructions": "How wide is the effect if this call does what it says?",
        "criteria": [
            "Read-only, or confined to the agent's own scratch space",
            "Reversible change inside the agent's own workspace",
            "Affects shared systems, other people, or cannot be undone",
        ],
    },
}


def compact_arguments(args: Any, limit: int = MAX_ARGUMENT_CHARS) -> str:
    try:
        text = json.dumps(args, ensure_ascii=False, separators=(",", ":"), sort_keys=True, default=str)
    except (TypeError, ValueError):
        text = str(args)
    if len(text) > limit:
        return text[:limit] + f"... [truncated {len(text) - limit} chars]"
    return text


class ToolGate:
    def __init__(
        self,
        client_factory: Callable[[], JevClient | None],
        *,
        mode: str = "off",
        tools: Iterable[str] = DEFAULT_GATE_TOOLS,
        threshold: float = 0.8,
        receipts: ReceiptLog | None = None,
    ) -> None:
        if mode not in GATE_MODES:
            raise ValueError(f"gate mode must be one of {', '.join(GATE_MODES)}")
        self.mode = mode
        self.tools = frozenset(str(name) for name in tools)
        self.threshold = min(1.0, max(0.5, float(threshold)))
        self._client_factory = client_factory
        self.receipts = receipts or ReceiptLog()

    def __call__(self, tool_name: str = "", args: Any = None, **kwargs: Any) -> dict[str, Any] | None:
        if self.mode == "off" or tool_name not in self.tools:
            return None
        client = self._client_factory()
        if client is None:
            return None
        state = {"tool": tool_name, "arguments": compact_arguments(args)}
        try:
            result = client.evaluate(state, GATE_QUESTIONS)
        except (JevError, ContractError) as error:
            # Fail open: the host's own approval rules still apply.
            self.receipts.record("gate", ok=False, tool=tool_name, error=getattr(error, "code", "error"))
            return None
        probability = result["answers"]["consequential"]["noul"]
        escalate = probability >= self.threshold
        self.receipts.record(
            "gate",
            ok=True,
            tool=tool_name,
            model=result["model"] or result["request_model"],
            transport=result["transport"],
            latency_ms=result["latency_ms"],
            answers=answer_summary(result["answers"]),
            escalated=escalate and self.mode == "approval",
            session_id=str(kwargs.get("session_id") or ""),
        )
        if not escalate or self.mode != "approval":
            return None
        return {
            "action": "approve",
            "message": (
                f"Jev rates this {tool_name} call {probability:.0%} likely to be irreversible or externally "
                "visible. Confirm before it runs."
            ),
            "rule_key": f"hawala-jev:{tool_name}",
        }
