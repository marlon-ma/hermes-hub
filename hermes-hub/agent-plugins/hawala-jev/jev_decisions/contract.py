"""The System One request/response contract, written down once and enforced twice.

Requests are validated before they leave the runtime so a malformed question is
a local error and never a billed round trip. Responses are validated before any
value is trusted so a drifted upstream shape surfaces as `contract_error`
rather than as a silently wrong decision.

Contract (POST https://api.typesafe.ai/v1/systemone):

    request  {"model": "jev-latest", "state": <object|string>,
              "questions": {<name>: {"type": "noul"|"choice"|"score",
                                     "instructions": str,
                                     "criteria": {opt: desc} | [level, ...]}}}
    response {"model": str, "answers": {<name>: {"type": ..., "noul": p |
              "choice": opt | "score": x, "confidence": c?, "probabilities": {...}?,
              "legend": {...}?}}, "usage": {"input_tokens": n, "output_tokens": n}}

Jev returns only values named in the schema, so a choice outside `criteria` or
a score outside the level range is a contract violation, not a judgment.
"""

from __future__ import annotations

import json
import re
from typing import Any

QUESTION_TYPES = ("noul", "choice", "score")
MAX_QUESTIONS = 16
MAX_CHOICE_OPTIONS = 255
MIN_CHOICE_OPTIONS = 2
MIN_SCORE_LEVELS = 2
MAX_SCORE_LEVELS = 10
MAX_INSTRUCTION_CHARS = 2000
MAX_CRITERION_CHARS = 400
MAX_STATE_BYTES = 32_000
DEFAULT_MODEL = "jev-latest"
_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_MODEL = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$")


class ContractError(ValueError):
    """A request or response that does not match the System One contract."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _text(value: Any, *, field: str, limit: int) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ContractError("invalid_question", f"{field} must be a non-empty string")
    if len(value) > limit:
        raise ContractError("invalid_question", f"{field} exceeds {limit} characters")
    return value.strip()


def _normalize_question(name: str, question: Any) -> dict[str, Any]:
    if not _NAME.match(name):
        raise ContractError("invalid_question", "question names are identifiers of at most 64 characters")
    if not isinstance(question, dict):
        raise ContractError("invalid_question", f"question {name} must be an object")
    kind = question.get("type")
    if kind not in QUESTION_TYPES:
        raise ContractError("invalid_question", f"question {name}: type must be one of {', '.join(QUESTION_TYPES)}")
    normalized: dict[str, Any] = {
        "type": kind,
        "instructions": _text(question.get("instructions"), field=f"question {name}: instructions", limit=MAX_INSTRUCTION_CHARS),
    }
    criteria = question.get("criteria")
    if kind == "noul":
        if criteria not in (None, {}, []):
            raise ContractError("invalid_question", f"question {name}: noul takes no criteria")
        return normalized
    if kind == "choice":
        if not isinstance(criteria, dict) or not (MIN_CHOICE_OPTIONS <= len(criteria) <= MAX_CHOICE_OPTIONS):
            raise ContractError(
                "invalid_question",
                f"question {name}: choice criteria must map {MIN_CHOICE_OPTIONS}-{MAX_CHOICE_OPTIONS} option names to descriptions",
            )
        options: dict[str, str] = {}
        for option, description in criteria.items():
            if not isinstance(option, str) or not option.strip() or len(option) > 128:
                raise ContractError("invalid_question", f"question {name}: option names are strings of at most 128 characters")
            options[option] = _text(description, field=f"question {name}: option {option}", limit=MAX_CRITERION_CHARS)
        normalized["criteria"] = options
        return normalized
    if not isinstance(criteria, list) or not (MIN_SCORE_LEVELS <= len(criteria) <= MAX_SCORE_LEVELS):
        raise ContractError(
            "invalid_question",
            f"question {name}: score criteria must be an ordered list of {MIN_SCORE_LEVELS}-{MAX_SCORE_LEVELS} levels",
        )
    normalized["criteria"] = [
        _text(level, field=f"question {name}: level {index}", limit=MAX_CRITERION_CHARS)
        for index, level in enumerate(criteria)
    ]
    return normalized


def normalize_request(state: Any, questions: Any, model: str | None = None) -> dict[str, Any]:
    """Validate and canonicalize one System One request. Raises ContractError."""
    if isinstance(state, str):
        if not state.strip():
            raise ContractError("invalid_state", "state must not be empty")
    elif not isinstance(state, (dict, list)):
        raise ContractError("invalid_state", "state must be a string, object or array")
    try:
        encoded = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError) as error:
        raise ContractError("invalid_state", "state must be JSON-serializable") from error
    if len(encoded.encode("utf-8")) > MAX_STATE_BYTES:
        raise ContractError("state_too_large", f"state exceeds {MAX_STATE_BYTES} bytes; summarize the evidence first")
    if not isinstance(questions, dict) or not questions:
        raise ContractError("invalid_question", "questions must be a non-empty object keyed by question name")
    if len(questions) > MAX_QUESTIONS:
        raise ContractError("invalid_question", f"at most {MAX_QUESTIONS} questions per request")
    chosen = (model or DEFAULT_MODEL).strip()
    if not _MODEL.match(chosen):
        raise ContractError("invalid_model", "model id contains unexpected characters")
    return {
        "model": chosen,
        "state": state,
        "questions": {name: _normalize_question(name, question) for name, question in questions.items()},
    }


def _probability(value: Any, *, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ContractError("contract_error", f"{field} is not a number")
    number = float(value)
    if not 0.0 <= number <= 1.0:
        raise ContractError("contract_error", f"{field} is outside [0, 1]")
    return number


def normalize_response(payload: Any, questions: dict[str, Any]) -> dict[str, Any]:
    """Validate a System One response against the questions that were asked.

    Returns {"model": str, "answers": {name: answer}, "usage": {...}} where every
    answer carries its typed value plus whatever calibration fields upstream
    supplied (confidence, probabilities, legend), passed through unchanged.
    """
    if not isinstance(payload, dict):
        raise ContractError("contract_error", "response is not an object")
    answers = payload.get("answers")
    if not isinstance(answers, dict):
        raise ContractError("contract_error", "response has no answers object")
    missing = sorted(set(questions) - set(answers))
    if missing:
        raise ContractError("contract_error", f"response is missing answers for: {', '.join(missing)}")
    normalized: dict[str, Any] = {}
    for name, question in questions.items():
        answer = answers.get(name)
        if not isinstance(answer, dict):
            raise ContractError("contract_error", f"answer {name} is not an object")
        kind = question["type"]
        if answer.get("type", kind) != kind:
            raise ContractError("contract_error", f"answer {name} has type {answer.get('type')!r}, expected {kind!r}")
        result: dict[str, Any] = {"type": kind}
        if kind == "noul":
            result["noul"] = _probability(answer.get("noul"), field=f"answer {name}: noul")
        elif kind == "choice":
            choice = answer.get("choice")
            if not isinstance(choice, str) or choice not in question["criteria"]:
                raise ContractError("contract_error", f"answer {name}: choice is not one of the offered options")
            result["choice"] = choice
        else:
            score = answer.get("score")
            if isinstance(score, bool) or not isinstance(score, (int, float)):
                raise ContractError("contract_error", f"answer {name}: score is not a number")
            upper = len(question["criteria"]) - 1
            if not 0.0 <= float(score) <= upper:
                raise ContractError("contract_error", f"answer {name}: score is outside [0, {upper}]")
            result["score"] = float(score)
        if "confidence" in answer and answer["confidence"] is not None:
            result["confidence"] = _probability(answer["confidence"], field=f"answer {name}: confidence")
        probabilities = answer.get("probabilities")
        if isinstance(probabilities, dict) and probabilities:
            result["probabilities"] = {
                str(key): _probability(value, field=f"answer {name}: probabilities[{key}]")
                for key, value in probabilities.items()
            }
        if isinstance(answer.get("legend"), dict):
            result["legend"] = dict(answer["legend"])
        normalized[name] = result
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
    tokens = {}
    for key in ("input_tokens", "output_tokens"):
        value = usage.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            tokens[key] = value
    model = payload.get("model")
    return {
        "model": model if isinstance(model, str) and model else None,
        "answers": normalized,
        "usage": tokens,
    }


def is_uncertain(answer: dict[str, Any], *, review_threshold: float) -> bool:
    """Whether an answer should go to review rather than drive automation.

    A noul near 0.5 is genuine uncertainty, not "medium". For choice and score
    the derived confidence is the calibration signal; a missing confidence is
    treated as uncertain because nothing else can vouch for the value.
    """
    if answer["type"] == "noul":
        return abs(answer["noul"] - 0.5) < 0.2
    confidence = answer.get("confidence")
    return confidence is None or confidence < review_threshold
