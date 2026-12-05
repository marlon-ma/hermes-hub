"""LLM engines for distillation: Anthropic Messages API (stdlib urllib) and a mock.

The anthropic engine honors ANTHROPIC_BASE_URL so containers that route through
the hermes model-gateway keep doing so; credentials come from the environment,
never from arguments (they would land in shell history).
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request

DEFAULT_MODEL = "claude-haiku-4-5-20251001"

_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.MULTILINE)


def parse_json_reply(text: str):
    """Parse a model reply that should be JSON, tolerating code fences."""
    cleaned = _FENCE.sub("", text.strip()).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start >= 0 and end > start:
        cleaned = cleaned[start:end + 1]
    return json.loads(cleaned)


class AnthropicEngine:
    def __init__(self, model: str | None = None) -> None:
        self.api_key = os.environ.get("ANTHROPIC_API_KEY", "")
        self.base_url = os.environ.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com").rstrip("/")
        self.model = model or os.environ.get("HERMES_IMPORT_MODEL", DEFAULT_MODEL)
        if not self.api_key:
            raise RuntimeError("ANTHROPIC_API_KEY is not set")

    def complete(self, system: str, user: str, max_tokens: int = 8192) -> str:
        payload = json.dumps({
            "model": self.model,
            "max_tokens": max_tokens,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }).encode("utf-8")
        request = urllib.request.Request(
            f"{self.base_url}/v1/messages",
            data=payload,
            headers={
                "content-type": "application/json",
                "x-api-key": self.api_key,
                "anthropic-version": "2023-06-01",
            },
        )
        last_error: Exception | None = None
        for attempt in range(5):
            try:
                with urllib.request.urlopen(request, timeout=600) as response:
                    body = json.loads(response.read().decode("utf-8"))
                return "".join(
                    block.get("text", "") for block in body.get("content", [])
                    if block.get("type") == "text"
                )
            except urllib.error.HTTPError as exc:
                last_error = exc
                if exc.code in (429, 500, 502, 503, 529):
                    time.sleep(min(2 ** attempt * 5, 60))
                    continue
                raise
            except (urllib.error.URLError, TimeoutError) as exc:
                last_error = exc
                time.sleep(min(2 ** attempt * 5, 60))
        raise RuntimeError(f"anthropic request failed after retries: {last_error}")


class OpenAIEngine:
    """OpenAI-protocol engine — lets distillation run through the hermes
    model-gateway with the credentials every runtime container already has
    (OPENAI_BASE_URL=http://model-gateway:8787/v1 + per-runtime OPENAI_API_KEY),
    so no new secrets are introduced."""

    def __init__(self, model: str | None = None) -> None:
        self.api_key = os.environ.get("OPENAI_API_KEY", "")
        self.base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        self.model = model or os.environ.get("HERMES_IMPORT_MODEL", "")
        if not self.api_key:
            raise RuntimeError("OPENAI_API_KEY is not set")
        if not self.model:
            raise RuntimeError("model is required for the openai engine "
                               "(--model or HERMES_IMPORT_MODEL)")

    def complete(self, system: str, user: str, max_tokens: int = 8192) -> str:
        # The codex upstream behind the gateway only accepts the streaming
        # Responses API (probed 2026-08-07: non-stream and max_output_tokens
        # are both rejected), so max_tokens is intentionally unused here.
        payload = json.dumps({
            "model": self.model,
            "instructions": system,
            "input": [{"role": "user",
                       "content": [{"type": "input_text", "text": user}]}],
            "store": False,
            "stream": True,
        }).encode("utf-8")
        request = urllib.request.Request(
            f"{self.base_url}/responses",
            data=payload,
            headers={
                "content-type": "application/json",
                "authorization": f"Bearer {self.api_key}",
                "accept": "text/event-stream",
            },
        )
        last_error: Exception | None = None
        for attempt in range(5):
            try:
                with urllib.request.urlopen(request, timeout=900) as response:
                    parts: list[str] = []
                    for raw in response:
                        line = raw.decode("utf-8", "replace").strip()
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            event = json.loads(data)
                        except json.JSONDecodeError:
                            continue
                        if event.get("type") == "response.output_text.delta":
                            parts.append(event.get("delta") or "")
                        elif event.get("type") == "response.failed":
                            raise RuntimeError(f"upstream response failed: {data[:300]}")
                    return "".join(parts)
            except urllib.error.HTTPError as exc:
                last_error = exc
                if exc.code in (429, 500, 502, 503, 529):
                    time.sleep(min(2 ** attempt * 5, 60))
                    continue
                raise
            except (urllib.error.URLError, TimeoutError) as exc:
                last_error = exc
                time.sleep(min(2 ** attempt * 5, 60))
        raise RuntimeError(f"openai request failed after retries: {last_error}")


class MockEngine:
    """Deterministic engine for tests and --engine mock dry runs.

    Extractor calls yield one modest candidate per conversation header found in
    the transcript; curator calls retain everything unchanged.
    """

    def complete(self, system: str, user: str, max_tokens: int = 8192) -> str:
        if "curator" in system.lower():
            decisions = []
            try:
                for i, item in enumerate(parse_json_reply(user)["candidates"]):
                    decisions.append({
                        "i": i, "action": "retain",
                        "confidence": item.get("confidence", 0.85),
                        "durability": item.get("durability", 0.8),
                        "importance": item.get("importance", 1),
                        "reason": "mock retain",
                    })
            except (json.JSONDecodeError, KeyError):
                pass
            return json.dumps({"decisions": decisions})
        conversations = []
        for match in re.finditer(
            r"^## Conversation \[(?P<id>[0-9a-f-]+)\] (?P<title>.*)$", user, re.MULTILINE
        ):
            conversations.append({
                "conv_id": match.group("id"),
                "tags": ["personal"],
                "candidates": [{
                    "content": f"Discussed: {match.group('title')[:100]}",
                    "kind": "fact",
                    "confidence": 0.85,
                    "durability": 0.8,
                    "importance": 1,
                }],
            })
        return json.dumps({"conversations": conversations})


def make_engine(name: str, model: str | None = None):
    if name == "anthropic":
        return AnthropicEngine(model)
    if name == "openai":
        return OpenAIEngine(model)
    if name == "mock":
        return MockEngine()
    raise ValueError(f"unknown engine: {name}")
