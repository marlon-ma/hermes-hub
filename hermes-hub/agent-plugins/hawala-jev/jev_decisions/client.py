"""A small, safe HTTP client for the System One endpoint.

Two transports, resolved at call time so a multiplexed profile's secret scope
is honoured:

* direct - `TYPESAFE_API_KEY` is present (a standalone Hermes install, e.g. a
  laptop): POST straight to TypeSafe.
* gateway - a Hawala runtime holds only its opaque `MODEL_GATEWAY_RUNTIME_TOKEN`
  and reaches `<OPENAI_BASE_URL>/systemone`; the model gateway injects the
  company TypeSafe key. The key never enters a runtime container.

Errors never carry request bodies, headers or raw provider responses.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable

from jev_decisions.contract import ContractError, normalize_request, normalize_response
from jev_decisions.redact import find_secrets, redact_contacts

TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone"
RETRYABLE_STATUSES = frozenset({429, 529})
MAX_RESPONSE_BYTES = 2_000_000
MIN_TIMEOUT = 1.0
MAX_TIMEOUT = 60.0
MAX_RETRIES = 3

SecretReader = Callable[[str], str]


class JevError(RuntimeError):
    """A failed decision request, safe to show to the model and to log."""

    def __init__(self, code: str, message: str, *, status: int | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.status = status


@dataclass(frozen=True)
class Transport:
    label: str  # "typesafe" or "gateway"
    endpoint: str
    bearer: str


def resolve_transport(read_secret: SecretReader, *, endpoint_override: str = "") -> Transport | None:
    """Pick the transport the current scope can use, or None when unconfigured."""
    direct = (read_secret("TYPESAFE_API_KEY") or "").strip()
    if direct:
        return Transport("typesafe", (endpoint_override or TYPESAFE_ENDPOINT).strip(), direct)
    gateway_token = (read_secret("MODEL_GATEWAY_RUNTIME_TOKEN") or "").strip()
    base_url = (read_secret("OPENAI_BASE_URL") or "").strip().rstrip("/")
    if gateway_token and (endpoint_override or base_url):
        endpoint = endpoint_override.strip() or f"{base_url}/systemone"
        return Transport("gateway", endpoint, gateway_token)
    return None


def _clamp_timeout(value: Any, default: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        number = default
    return min(MAX_TIMEOUT, max(MIN_TIMEOUT, number))


class JevClient:
    def __init__(
        self,
        transport: Transport,
        *,
        model: str = "jev-latest",
        timeout_seconds: float = 8.0,
        max_retries: int = 1,
        opener: Callable[..., Any] = urllib.request.urlopen,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        parsed = urllib.parse.urlsplit(transport.endpoint)
        if parsed.scheme not in {"https", "http"} or not parsed.hostname:
            raise JevError("bad_endpoint", "decision endpoint must be an http(s) URL")
        if parsed.scheme == "http" and transport.label != "gateway":
            raise JevError("bad_endpoint", "TypeSafe direct transport requires https")
        self.transport = transport
        self.model = model
        self.timeout = _clamp_timeout(timeout_seconds, 8.0)
        self.max_retries = max(0, min(MAX_RETRIES, int(max_retries)))
        self._opener = opener
        self._sleep = sleep

    def evaluate(self, state: Any, questions: dict[str, Any], *, model: str | None = None) -> dict[str, Any]:
        """One validated round trip. Returns the normalized response plus latency_ms."""
        request = normalize_request(state, questions, model or self.model)
        encoded_state = json.dumps(request["state"], ensure_ascii=False, separators=(",", ":"))
        secrets = find_secrets(encoded_state)
        if secrets:
            raise JevError("secret_pattern", f"state contains what looks like a secret ({', '.join(secrets)}); remove it before asking")
        cleaned = redact_contacts(encoded_state)
        if cleaned != encoded_state:
            request["state"] = json.loads(cleaned)
        body = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.transport.bearer}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Accept-Encoding": "identity",
            "User-Agent": "hawala-jev/0.1",
        }
        started = time.monotonic()
        payload = self._post(body, headers)
        try:
            result = normalize_response(payload, request["questions"])
        except ContractError as error:
            raise JevError(error.code, str(error)) from error
        result["latency_ms"] = round((time.monotonic() - started) * 1000)
        result["transport"] = self.transport.label
        result["request_model"] = request["model"]
        return result

    def _post(self, body: bytes, headers: dict[str, str]) -> Any:
        attempt = 0
        while True:
            request = urllib.request.Request(self.transport.endpoint, data=body, headers=headers, method="POST")
            try:
                with self._opener(request, timeout=self.timeout) as response:
                    raw = response.read(MAX_RESPONSE_BYTES + 1)
                    status = getattr(response, "status", 200)
            except urllib.error.HTTPError as error:
                status = error.code
                if status in RETRYABLE_STATUSES and attempt < self.max_retries:
                    self._sleep(_retry_delay(error.headers.get("Retry-After") if error.headers else None, attempt))
                    attempt += 1
                    continue
                raise JevError(_code_for(status), _message_for(status), status=status) from None
            except (urllib.error.URLError, TimeoutError, OSError) as error:
                raise JevError("network", f"decision endpoint unreachable ({type(error).__name__})") from None
            if len(raw) > MAX_RESPONSE_BYTES:
                raise JevError("response_too_large", "decision response exceeded the 2 MB safety limit", status=status)
            try:
                return json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                raise JevError("contract_error", "decision response was not JSON", status=status) from None


def _retry_delay(retry_after: str | None, attempt: int) -> float:
    if retry_after:
        try:
            return min(30.0, max(0.0, float(retry_after)))
        except ValueError:
            pass
    return float(min(2 ** attempt, 8))


def _code_for(status: int) -> str:
    if status in {401, 403}:
        return "unauthorized"
    if status == 429:
        return "rate_limited"
    if status == 413:
        return "state_too_large"
    if 400 <= status < 500:
        return "rejected"
    return "upstream_error"


def _message_for(status: int) -> str:
    return {
        "unauthorized": "decision credential was rejected; check TYPESAFE_API_KEY or the gateway route",
        "rate_limited": "decision endpoint is rate limiting; retry later",
        "state_too_large": "decision endpoint rejected the state as too large",
        "rejected": f"decision endpoint rejected the request (HTTP {status})",
        "upstream_error": f"decision endpoint failed (HTTP {status})",
    }[_code_for(status)]
