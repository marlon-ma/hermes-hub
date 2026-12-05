"""The two explicit tools: `jev_decide` (raw primitives) and `jev_route` (pick one).

Both return a JSON envelope that is honest about what a decision is:
`advisory_only: true` and `execution_authorized: false` on every success. The
host model keeps planning, tool execution and accountability; Jev only tells it
how likely something is, which option fits, or how something scores.
"""

from __future__ import annotations

import json
from typing import Any, Callable

from jev_decisions.client import JevClient, JevError
from jev_decisions.contract import ContractError, is_uncertain
from jev_decisions.receipts import ReceiptLog, answer_summary

MAX_ROUTE_CANDIDATES = 64

DECIDE_SCHEMA: dict[str, Any] = {
    "name": "jev_decide",
    "description": (
        "Ask TypeSafe Jev (a System One decision model) up to 16 bounded questions about supplied evidence. "
        "Question types: noul (probability a yes/no proposition is true), choice (pick one option from named "
        "criteria; returns probabilities and confidence), score (rate against ordered levels; returns a score, "
        "distribution and confidence). Use it for classification, triage, ranking, relevance and claim checks "
        "against evidence you already have. It does not fetch, reason in steps, generate text, or authorize "
        "anything; answers are advisory and low-confidence answers must go to review."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "state": {
                "description": "Evidence only: the text or object the questions are about. Keep secrets out; summarize before 32 KB.",
                "anyOf": [{"type": "string"}, {"type": "object"}, {"type": "array"}],
            },
            "questions": {
                "type": "object",
                "description": (
                    "Map of question name to {type: noul|choice|score, instructions: str, criteria}. "
                    "choice criteria: {option: description}; score criteria: ordered list of level descriptions; noul: none."
                ),
                "additionalProperties": {
                    "type": "object",
                    "properties": {
                        "type": {"type": "string", "enum": ["noul", "choice", "score"]},
                        "instructions": {"type": "string"},
                        "criteria": {"anyOf": [{"type": "object"}, {"type": "array"}]},
                    },
                    "required": ["type", "instructions"],
                },
            },
            "model": {"type": "string", "description": "Optional pinned Jev model id; defaults to the configured alias."},
        },
        "required": ["state", "questions"],
    },
}

ROUTE_SCHEMA: dict[str, Any] = {
    "name": "jev_route",
    "description": (
        "Pick exactly one candidate for a task using Jev: which Agent should own a Kanban card, which team a "
        "ticket belongs to, which playbook applies. Give 2-64 candidates with one-line descriptions. Returns the "
        "selected id, its probability and confidence, and needs_review when confidence is below the threshold. "
        "Advisory: you still decide whether to dispatch."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "task": {"type": "string", "description": "What needs to be routed, with the evidence that matters."},
            "candidates": {
                "type": "array",
                "minItems": 2,
                "maxItems": MAX_ROUTE_CANDIDATES,
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string", "description": "Stable identifier, e.g. an Agent slug."},
                        "description": {"type": "string", "description": "What this candidate is for."},
                    },
                    "required": ["id", "description"],
                },
            },
            "instructions": {"type": "string", "description": "Optional routing question override."},
            "min_confidence": {"type": "number", "minimum": 0, "maximum": 1},
        },
        "required": ["task", "candidates"],
    },
}


def _error(code: str, message: str, **extra: Any) -> dict[str, Any]:
    return {"ok": False, "error": code, "message": message, "advisory_only": True, "execution_authorized": False, **extra}


class DecisionTools:
    """Handlers bound to a lazily created client so secrets resolve per call."""

    def __init__(
        self,
        client_factory: Callable[[], JevClient | None],
        *,
        review_threshold: float = 0.6,
        receipts: ReceiptLog | None = None,
    ) -> None:
        self._client_factory = client_factory
        self.review_threshold = review_threshold
        self.receipts = receipts or ReceiptLog()

    def decide(self, args: dict[str, Any], **_kwargs: Any) -> str:
        return json.dumps(self._decide(args), ensure_ascii=False)

    def route(self, args: dict[str, Any], **_kwargs: Any) -> str:
        return json.dumps(self._route(args), ensure_ascii=False)

    def _evaluate(self, kind: str, state: Any, questions: dict[str, Any], model: str | None) -> dict[str, Any]:
        client = self._client_factory()
        if client is None:
            return _error("not_configured", "Jev is not configured for this runtime (no TYPESAFE_API_KEY and no gateway route).")
        try:
            result = client.evaluate(state, questions, model=model)
        except ContractError as error:
            return _error(error.code, str(error))
        except JevError as error:
            self.receipts.record(kind, ok=False, error=error.code, status=error.status, transport=client.transport.label)
            return _error(error.code, str(error))
        for answer in result["answers"].values():
            answer["needs_review"] = is_uncertain(answer, review_threshold=self.review_threshold)
        self.receipts.record(
            kind,
            ok=True,
            model=result["model"] or result["request_model"],
            transport=result["transport"],
            latency_ms=result["latency_ms"],
            answers=answer_summary(result["answers"]),
        )
        return {
            "ok": True,
            "model": result["model"] or result["request_model"],
            "answers": result["answers"],
            "usage": result["usage"],
            "latency_ms": result["latency_ms"],
            "advisory_only": True,
            "execution_authorized": False,
        }

    def _decide(self, args: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(args, dict):
            return _error("invalid_arguments", "arguments must be an object")
        model = args.get("model")
        return self._evaluate("decide", args.get("state"), args.get("questions"), model if isinstance(model, str) else None)

    def _route(self, args: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(args, dict):
            return _error("invalid_arguments", "arguments must be an object")
        task = args.get("task")
        candidates = args.get("candidates")
        if not isinstance(task, str) or not task.strip():
            return _error("invalid_arguments", "task must be a non-empty string")
        if not isinstance(candidates, list) or not 2 <= len(candidates) <= MAX_ROUTE_CANDIDATES:
            return _error("invalid_arguments", f"candidates must list 2-{MAX_ROUTE_CANDIDATES} entries")
        criteria: dict[str, str] = {}
        for candidate in candidates:
            if not isinstance(candidate, dict):
                return _error("invalid_arguments", "each candidate is an object with id and description")
            identifier = candidate.get("id")
            description = candidate.get("description")
            if not isinstance(identifier, str) or not identifier.strip() or not isinstance(description, str) or not description.strip():
                return _error("invalid_arguments", "each candidate needs a non-empty id and description")
            if identifier in criteria:
                return _error("invalid_arguments", f"duplicate candidate id: {identifier}")
            criteria[identifier] = description.strip()
        instructions = args.get("instructions")
        if not isinstance(instructions, str) or not instructions.strip():
            instructions = "Which candidate is the best fit to own this task? Pick the one whose description matches the work."
        threshold = args.get("min_confidence")
        if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0 <= threshold <= 1:
            threshold = self.review_threshold
        result = self._evaluate(
            "route",
            {"task": task.strip()},
            {"owner": {"type": "choice", "instructions": instructions.strip(), "criteria": criteria}},
            None,
        )
        if not result.get("ok"):
            return result
        answer = result["answers"]["owner"]
        confidence = answer.get("confidence")
        probabilities = answer.get("probabilities", {})
        return {
            "ok": True,
            "model": result["model"],
            "selected": answer["choice"],
            "confidence": confidence,
            "probability": probabilities.get(answer["choice"]),
            "probabilities": probabilities,
            "needs_review": confidence is None or confidence < float(threshold),
            "min_confidence": float(threshold),
            "usage": result["usage"],
            "latency_ms": result["latency_ms"],
            "advisory_only": True,
            "execution_authorized": False,
        }
