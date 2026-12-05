#!/usr/bin/env python3
"""Credential-isolating OpenAI-compatible gateway for Hermes runtimes."""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import sqlite3
import ssl
import sys
import threading
import time
import urllib.parse
import urllib.request
from collections import defaultdict, deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


MAX_BODY_BYTES = 4 * 1024 * 1024
# The decision endpoint is a different wire from the chat/responses ones: a
# state plus typed questions in, typed answers out, no text generated. It is
# routed here anyway, because this is the one place a company model credential
# lives and the one place company model spend is metered. A decision call made
# straight from a worker would be neither.
DECISION_PATH = "/v1/systemone"
BROWSER_DECISION_PATH = "/v1/browser/decisions"
BROWSER_TEXT_PATH = "/v1/browser/text"
ALLOWED_REQUESTS = {
    ("GET", "/v1/models"),
    ("POST", "/v1/chat/completions"),
    ("POST", "/v1/responses"),
    ("POST", DECISION_PATH),
    ("POST", BROWSER_DECISION_PATH),
    ("POST", BROWSER_TEXT_PATH),
}
# Decision requests (TypeSafe Jev, System One). Same runtime-token gate, same
# per-runtime rate limit, same ledger — but a separate, company-only upstream
# with its own credential that never enters a runtime container. Bodies are
# small (a bounded state plus questions), buffered whole, and never streamed.
DECISION_REQUESTS = {("POST", "/v1/systemone")}
DECISION_MAX_BODY_BYTES = 256 * 1024
DECISION_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
DECISION_DEFAULT_UPSTREAM = "https://api.typesafe.ai/v1"
DECISION_PROVIDER_LABEL = "typesafe"

FORWARDED_REQUEST_HEADERS = {"accept", "content-type", "openai-beta"}
FORWARDED_RESPONSE_HEADERS = {
    "content-length",
    "content-type",
    "openai-organization",
    "openai-processing-ms",
    "openai-project",
    "x-request-id",
}


# Spend metering. Every model call the runtimes make terminates here, so this
# is the one place the company can meter its token spend. The ledger keeps
# aggregate-safe fields only — token counts, latency, status — and NEVER any
# message content, titles, or headers. Rows are summed into Supabase hourly by
# the runtime worker (model_usage_rollup.py); the gateway itself never phones
# home. Disabled unless MODEL_USAGE_LEDGER_PATH points at a writable file
# (the container filesystem is read-only, so the path must be on a volume).
METERED_PATHS = frozenset({"/v1/chat/completions", "/v1/responses", DECISION_PATH, BROWSER_DECISION_PATH, BROWSER_TEXT_PATH})
# Streams are metered from their final usage chunk; keeping only the tail keeps
# memory bounded while comfortably covering the last SSE event of any response.
USAGE_TAIL_BYTES = 256 * 1024


class UsageLedger:
    """Append-only droplet-local SQLite spend ledger (WAL, content-free)."""

    def __init__(self, path: str) -> None:
        self.path = path
        self.lock = threading.Lock()
        self.connection = sqlite3.connect(path, check_same_thread=False)
        self.connection.execute("PRAGMA journal_mode=WAL")
        # WAL survives a gateway restart; the hourly rollup checkpoints it.
        self.connection.execute("PRAGMA synchronous=NORMAL")
        self.connection.execute("PRAGMA busy_timeout=5000")
        self.connection.execute(
            "CREATE TABLE IF NOT EXISTS model_usage ("
            " id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " ts REAL NOT NULL,"
            " runtime_id TEXT NOT NULL,"
            " workspace_mode TEXT NOT NULL,"
            " provider TEXT NOT NULL,"
            " model TEXT,"
            " prompt_tokens INTEGER,"
            " completion_tokens INTEGER,"
            " latency_ms INTEGER NOT NULL,"
            " status INTEGER NOT NULL,"
            " source TEXT NOT NULL DEFAULT 'company')"
        )
        self.connection.execute(
            "CREATE INDEX IF NOT EXISTS model_usage_ts_idx ON model_usage (ts)"
        )
        self.connection.commit()

    @staticmethod
    def from_environment() -> "UsageLedger | None":
        path = os.environ.get("MODEL_USAGE_LEDGER_PATH", "").strip()
        if not path:
            audit("usage_ledger_disabled")
            return None
        try:
            return UsageLedger(path)
        except sqlite3.Error as error:
            # A broken ledger must never take model access down with it.
            audit("usage_ledger_unavailable", error=type(error).__name__)
            return None

    def record(
        self,
        *,
        ts: float,
        runtime_id: str,
        workspace_mode: str,
        provider: str,
        model: str | None,
        prompt_tokens: int | None,
        completion_tokens: int | None,
        latency_ms: int,
        status: int,
        source: str,
    ) -> None:
        try:
            with self.lock:
                self.connection.execute(
                    "INSERT INTO model_usage"
                    " (ts, runtime_id, workspace_mode, provider, model,"
                    "  prompt_tokens, completion_tokens, latency_ms, status, source)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        ts,
                        runtime_id,
                        workspace_mode,
                        provider,
                        model,
                        prompt_tokens,
                        completion_tokens,
                        latency_ms,
                        status,
                        source,
                    ),
                )
                self.connection.commit()
        except sqlite3.Error as error:
            audit("usage_record_failed", error=type(error).__name__)


def _usage_fields(payload: Any) -> tuple[str | None, int | None, int | None] | None:
    """(model, prompt_tokens, completion_tokens) from one JSON object, or None.

    Handles both response shapes the gateway proxies: chat completions and the
    Responses API (whose stream wraps the totals in a `response.completed`
    envelope). Token keys are normalized across providers: prompt/completion
    (chat) and input/output (responses).
    """
    if not isinstance(payload, dict):
        return None
    envelope = payload.get("response")
    candidate = envelope if isinstance(envelope, dict) else payload
    usage = candidate.get("usage")
    if not isinstance(usage, dict):
        return None
    prompt = usage.get("prompt_tokens", usage.get("input_tokens"))
    completion = usage.get("completion_tokens", usage.get("output_tokens"))
    prompt = prompt if isinstance(prompt, int) and not isinstance(prompt, bool) else None
    completion = (
        completion if isinstance(completion, int) and not isinstance(completion, bool) else None
    )
    if prompt is None and completion is None:
        return None
    model = candidate.get("model")
    return (model if isinstance(model, str) else None, prompt, completion)


def extract_usage(
    tail: bytes, content_type: str
) -> tuple[str | None, int | None, int | None] | None:
    """Pull the usage block out of a buffered response tail.

    For SSE streams the *final* usage-bearing chunk wins (chat streams emit it
    once at the end; the Responses stream emits `response.completed`). Any
    parse failure returns None — the call is still counted, tokens stay null.
    """
    try:
        if "text/event-stream" in content_type.lower():
            found = None
            for raw_line in tail.splitlines():
                line = raw_line.strip()
                if not line.startswith(b"data:"):
                    continue
                data = line[5:].strip()
                if not data or data == b"[DONE]":
                    continue
                try:
                    fields = _usage_fields(json.loads(data))
                except (ValueError, UnicodeDecodeError):
                    continue
                if fields is not None:
                    found = fields
            return found
        return _usage_fields(json.loads(tail))
    except Exception:
        return None


def request_model(body: bytes | None) -> str | None:
    """The model named in the request body — the fallback attribution when a
    response carried no parseable usage/model (e.g. upstream 5xx)."""
    if not body:
        return None
    try:
        payload = json.loads(body)
    except Exception:
        return None
    model = payload.get("model") if isinstance(payload, dict) else None
    return model if isinstance(model, str) and model else None


def required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def codex_headers(access_token: str) -> dict[str, str]:
    """Return the first-party-shaped headers required by the Codex backend."""
    headers = {
        "Authorization": f"Bearer {access_token}",
        "User-Agent": "codex_cli_rs/0.0.0 (Hawala Hermes Gateway)",
        "originator": "codex_cli_rs",
    }
    try:
        import base64

        parts = access_token.split(".")
        if len(parts) >= 2:
            payload = parts[1] + "=" * (-len(parts[1]) % 4)
            claims = json.loads(base64.urlsafe_b64decode(payload))
            account_id = claims.get("https://api.openai.com/auth", {}).get(
                "chatgpt_account_id"
            )
            if isinstance(account_id, str) and account_id:
                headers["ChatGPT-Account-ID"] = account_id
    except Exception:
        pass
    return headers


class RouteStore:
    def __init__(self, path: str) -> None:
        self.path = Path(path)
        self.modified_at = -1
        self.routes: dict[str, dict[str, str]] = {}
        self.lock = threading.Lock()

    def load(self) -> None:
        file_stat = self.path.stat()
        if file_stat.st_mode & 0o077:
            raise RuntimeError("Model gateway routes must have mode 0600")
        if file_stat.st_mtime_ns == self.modified_at:
            return
        with self.lock:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
            routes = payload.get("token_hashes") if isinstance(payload, dict) else None
            if not isinstance(routes, dict) or not routes:
                raise RuntimeError("Model gateway routes must contain token_hashes")
            self.routes = routes
            self.modified_at = file_stat.st_mtime_ns

    def resolve(self, token: str) -> dict[str, str] | None:
        self.load()
        route = self.routes.get(token_digest(token))
        return route if isinstance(route, dict) else None


class SlidingWindowLimiter:
    def __init__(self, requests_per_minute: int) -> None:
        self.limit = requests_per_minute
        self.events: dict[str, deque[float]] = defaultdict(deque)
        self.lock = threading.Lock()

    def allow(self, runtime_id: str) -> bool:
        timestamp = time.monotonic()
        cutoff = timestamp - 60
        with self.lock:
            events = self.events[runtime_id]
            while events and events[0] < cutoff:
                events.popleft()
            if len(events) >= self.limit:
                return False
            events.append(timestamp)
            return True


def allowlisted_upstream(
    base_url: str,
    allowed_hosts: set[str],
    label: str,
    *,
    private_http_host: str | None = None,
) -> urllib.parse.ParseResult:
    """Parse an upstream URL and refuse it unless it is HTTPS on an allowlisted
    host. The one exception is a named private HTTP host (the Codex broker on
    the compose network). Every upstream the gateway dials passes through here."""
    upstream = urllib.parse.urlparse(base_url)
    private_http = (
        private_http_host is not None
        and upstream.scheme == "http"
        and upstream.hostname == private_http_host
    )
    if (upstream.scheme != "https" and not private_http) or not upstream.hostname:
        raise RuntimeError(f"{label} upstream must use HTTPS")
    if upstream.hostname.lower() not in allowed_hosts:
        raise RuntimeError(f"{label} upstream host is not allowlisted")
    return upstream


def bearer_headers(credential: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {credential}",
        "User-Agent": "hawala-hermes-model-gateway/1.0",
    }


class GatewayConfig:
    def __init__(self) -> None:
        self.auth_mode = os.environ.get(
            "COMPANY_MODEL_AUTH_MODE", "api_key"
        ).strip().lower()
        if self.auth_mode not in {"api_key", "codex_oauth", "broker"}:
            raise RuntimeError("Unsupported company model auth mode")
        allowed_hosts = {
            item.strip().lower()
            for item in os.environ.get(
                "MODEL_GATEWAY_ALLOWED_UPSTREAM_HOSTS",
                "chatgpt.com" if self.auth_mode == "codex_oauth" else (
                    "codex-auth-broker" if self.auth_mode == "broker" else "api.openai.com"
                ),
            ).split(",")
            if item.strip()
        }
        upstream = allowlisted_upstream(
            required("COMPANY_OPENAI_BASE_URL"),
            allowed_hosts,
            "Company model",
            private_http_host="codex-auth-broker" if self.auth_mode == "broker" else None,
        )
        # Reused by personal (BYO-key) and decision routing too: any upstream
        # host the gateway connects to must clear the same allowlist.
        self.allowed_hosts = allowed_hosts
        self.upstream = upstream
        self.company_api_key = (
            required("COMPANY_OPENAI_API_KEY")
            if self.auth_mode in {"api_key", "broker"}
            else ""
        )
        self.routes = RouteStore(required("MODEL_GATEWAY_ROUTES_FILE"))
        browser_routes_file = os.environ.get("MODEL_GATEWAY_BROWSER_ROUTES_FILE", "").strip()
        self.browser_routes = RouteStore(browser_routes_file) if browser_routes_file else None
        self.limiter = SlidingWindowLimiter(
            max(1, int(os.environ.get("MODEL_GATEWAY_REQUESTS_PER_MINUTE", "120")))
        )
        # Spend-ledger attribution label. Both codex modes bill the same Codex
        # subscription, so they share one label unless overridden.
        self.provider_label = (
            os.environ.get("MODEL_GATEWAY_PROVIDER_LABEL", "").strip()
            or ("codex" if self.auth_mode in {"codex_oauth", "broker"} else "openai")
        )
        # Company-paid model ids that a personal route may name explicitly;
        # matched by value so "Auto"/default model traffic stays company-paid
        # even when it is not prefixed openai-codex/.
        self.company_default_model = os.environ.get("COMPANY_DEFAULT_MODEL", "deepseek-v4-flash").strip()
    def upstream_path(self, request_path: str) -> str:
        if self.auth_mode == "codex_oauth" and request_path.startswith("/v1/"):
            request_path = request_path[3:]
        base = self.upstream.path.rstrip("/")
        if base.endswith("/v1") and request_path.startswith("/v1"):
            return f"{base}{request_path[3:]}"
        return f"{base}{request_path}"

    def upstream_headers(self) -> dict[str, str]:
        if self.auth_mode in {"api_key", "broker"}:
            return bearer_headers(self.company_api_key)

        # The gateway image is the Hermes image. HERMES_HOME points at the
        # narrowly-mounted Company credential directory, so token refresh and
        # rotation stay in the Company trust boundary.
        from hermes_cli.auth import resolve_codex_runtime_credentials

        credentials = resolve_codex_runtime_credentials(refresh_if_expiring=True)
        access_token = str(credentials.get("api_key") or "").strip()
        if not access_token:
            raise RuntimeError("Company Codex OAuth credential is unavailable")
        return codex_headers(access_token)


class CodexBrokerConfig:
    def __init__(self) -> None:
        self.shared_token = required("COMPANY_OPENAI_API_KEY")
        self.upstream_host = "chatgpt.com"
        self.upstream_base = "/backend-api/codex"

    def upstream_headers(self) -> dict[str, str]:
        from hermes_cli.auth import resolve_codex_runtime_credentials

        credentials = resolve_codex_runtime_credentials(refresh_if_expiring=True)
        access_token = str(credentials.get("api_key") or "").strip()
        if not access_token:
            raise RuntimeError("Company Codex OAuth credential is unavailable")
        return codex_headers(access_token)


class DecisionConfig:
    """The System One decision upstream: its own URL, its own credential.

    Kept apart from the company chat upstream on purpose. It is not a model a
    runtime may select — it answers no chat request and generates no text — so
    it never appears on a route and is always company-paid. Unconfigured is a
    valid state: the decision endpoint then answers 503 and the browser worker
    stays on its model-driven path.

    DECISION_MODEL_URL is the complete endpoint, because the gateway forwards
    exactly one path here and providers disagree on what it is called:
    TypeSafe serves /v1/systemone, OpenRouter serves /api/alpha/decisions.
    """

    def __init__(self, allowed_hosts: set[str]) -> None:
        url = os.environ.get("DECISION_MODEL_URL", "").strip()
        key = os.environ.get("DECISION_MODEL_API_KEY", "").strip()
        if not url and not key:
            # Compatibility with the generic hawala-jev deployment settings.
            key = os.environ.get("TYPESAFE_API_KEY", "").strip()
            base = os.environ.get("JEV_UPSTREAM_BASE_URL", "").strip() or DECISION_DEFAULT_UPSTREAM
            url = base.rstrip("/") + ("/systemone" if base.rstrip("/").endswith("/v1") else "/v1/systemone")
        if not url or not key:
            raise RuntimeError("Decision model upstream is not configured")
        self.upstream = allowlisted_upstream(url, allowed_hosts, "Decision model")
        self.target_path = self.upstream.path or "/"
        self.api_key = key
        self.default_model = os.environ.get("DECISION_MODEL", "").strip() or (
            "typesafe/jev-1.13" if self.upstream.hostname == "openrouter.ai" else "jev-latest"
        )
        self.provider_label = (
            os.environ.get("DECISION_MODEL_PROVIDER_LABEL", "").strip() or "typesafe"
        )

    def upstream_headers(self) -> dict[str, str]:
        return bearer_headers(self.api_key)


CONFIG: GatewayConfig
DECISION: DecisionConfig | None = None
LEDGER: UsageLedger | None = None


def audit(event: str, **fields: Any) -> None:
    record = {"event": event, "timestamp": time.time(), **fields}
    print(json.dumps(record, separators=(",", ":"), sort_keys=True), flush=True)


# Per-user BYO-key routing (model_source == "personal"). v1 deliberately
# serves only the OpenAI-wire-compatible providers; anthropic/google keys are
# stored by the credential broker but NOT routed until a translation layer
# exists — a request for them falls back to company sponsorship (audited).
PERSONAL_PROVIDER_UPSTREAMS: dict[str, tuple[str, str]] = {
    # (host, base path prefixed to the incoming /v1/... path). DeepSeek and
    # Anthropic both serve the OpenAI wire at <host>/v1/..., so like OpenAI
    # they need no prefix — the client's own /v1 is already correct.
    #
    # Anthropic rides its OpenAI SDK compatibility layer
    # (https://api.anthropic.com/v1/chat/completions, Authorization: Bearer).
    # Anthropic documents that layer as a testing/comparison surface rather
    # than a production one, and it drops several things the native Messages
    # API has: NO prompt caching (the big one — repeated context is re-billed
    # in full), `response_format` and tool `strict` are ignored, and thinking
    # output is not returned. Requests still succeed; they are just plainer
    # and pricier than the same key would be on the native API. Routing it is
    # still the honest option — the alternative is accepting the owner's key
    # and silently spending the company's instead.
    "anthropic": ("api.anthropic.com", ""),
    "deepseek": ("api.deepseek.com", ""),
    "openai": ("api.openai.com", ""),
    "openrouter": ("openrouter.ai", "/api"),
}


COMPANY_MODEL_ID_PREFIX = "openai-codex/"


def relay_decision(
    body: bytes,
    config: "DecisionConfig",
    *,
    connection_factory: Any = None,
) -> tuple[int, bytes, str]:
    """POST one decision request upstream with the company key; buffer the reply.

    Returns (status, payload, content_type). Raises OSError/HTTPException on a
    transport failure so the caller can answer 502 without ever having sent
    headers. No retry: the runtime-side client owns the (bounded) retry policy
    and a double-billed decision is worse than a retried one.
    """
    # Resolve the generic plugin's default alias at the company boundary.
    # Explicit model selections and the rest of the native payload survive.
    try:
        request = json.loads(body)
        if isinstance(request, dict) and request.get("model") == "jev-latest":
            request["model"] = config.default_model
            body = json.dumps(request, ensure_ascii=False).encode("utf-8")
    except (ValueError, UnicodeError):
        pass  # Let the upstream validate malformed native requests.
    factory = connection_factory or (
        lambda host, port: http.client.HTTPSConnection(
            host, port, timeout=60, context=ssl.create_default_context()
        )
    )
    connection = factory(config.upstream.hostname, config.upstream.port or 443)
    try:
        connection.request(
            "POST",
            config.target_path,
            body=body,
            headers={
                "Authorization": f"Bearer {config.api_key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Accept-Encoding": "identity",
                "User-Agent": "hawala-hermes-model-gateway/1.0",
            },
        )
        upstream = connection.getresponse()
        payload = upstream.read(DECISION_MAX_RESPONSE_BYTES + 1)
        if len(payload) > DECISION_MAX_RESPONSE_BYTES:
            return 502, b'{"error":{"message":"Decision response too large.","type":"gateway_error"}}', "application/json"
        return upstream.status, payload, upstream.getheader("Content-Type") or "application/json"
    finally:
        connection.close()


def request_body_model(body: bytes | None) -> str | None:
    """Return the ``model`` id from a chat/responses request body, if any."""
    if not body:
        return None
    try:
        payload = json.loads(body)
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    model = payload.get("model")
    return str(model).strip() if isinstance(model, str) else None


def strip_company_model_prefix(
    body: bytes | None,
    requested_model: str | None,
) -> bytes | None:
    """Rewrite a routed company-model request to the bare upstream model id.

    The agent sends ``openai-codex/gpt-5.6-terra`` (the UI-facing id); the
    Company Codex upstream only accepts the bare id (``gpt-5.6-terra``), the
    same id Hermes' own openai-codex provider strips before sending on the
    Company runtime. Without this rewrite, personal->company routing forwards
    the prefixed id and the upstream rejects it with HTTP 400 (observed
    2026-08-09). Non-JSON or unparseable bodies pass through unchanged; the
    upstream decides.
    """
    if (
        body is None
        or not requested_model
        or not requested_model.startswith(COMPANY_MODEL_ID_PREFIX)
    ):
        return body
    try:
        payload = json.loads(body)
    except (ValueError, TypeError):
        return body
    if not isinstance(payload, dict) or not isinstance(payload.get("model"), str):
        return body
    payload["model"] = requested_model[len(COMPANY_MODEL_ID_PREFIX):]
    return json.dumps(payload).encode()


PERSONAL_ROUTING_UNAVAILABLE_MESSAGE = (
    "Your model key could not be used (broker unreachable or key removed). "
    "Falling back is disabled; fix the key in Connections or switch to the company model."
)

# The broker call sits in the hot path of every personal-routed request. A
# short in-process TTL cache keeps a healthy broker off the critical path and
# turns a broker outage into a fast, predictable 503 instead of every request
# blocking for the full network timeout. Negative results (broker down, key
# deleted) get a short TTL so a fixed key or a restarted broker recovers fast.
PERSONAL_CREDENTIAL_CACHE_POSITIVE_TTL_SECONDS = 60.0
PERSONAL_CREDENTIAL_CACHE_NEGATIVE_TTL_SECONDS = 15.0
PERSONAL_CREDENTIAL_BROKER_TIMEOUT_SECONDS = 3.0
_personal_credential_cache: dict[str, tuple[float, dict[str, Any] | None]] = {}
_personal_credential_cache_lock = threading.Lock()


def reset_personal_credential_cache() -> None:
    """Test seam: clear the in-process broker-resolve cache."""
    with _personal_credential_cache_lock:
        _personal_credential_cache.clear()


personal_provider_headers = bearer_headers


def resolve_personal_credential(reference: Any) -> dict[str, Any] | None:
    """Resolve a broker reference into {provider, credential, defaultModel}.

    Loopback call to the model credential broker, cached in-process for
    PERSONAL_CREDENTIAL_CACHE_*_TTL_SECONDS keyed by reference. Returns None
    on ANY failure (broker down, key deleted, env unset) — the caller must
    fail the request closed rather than fall back to company sponsorship. The
    response body is never logged — it contains a provider API key.
    """
    reference = str(reference or "").strip()
    base = os.environ.get("HERMES_MODEL_CREDENTIAL_BROKER_URL", "").strip().rstrip("/")
    token = os.environ.get("HERMES_MODEL_CREDENTIAL_BROKER_TOKEN", "").strip()
    if not reference or not base or not token:
        return None
    # References are broker-minted opaque ids; reject anything path-shaped.
    if any(ch in reference for ch in "/\\?#%") or len(reference) > 128:
        return None

    now = time.monotonic()
    with _personal_credential_cache_lock:
        cached = _personal_credential_cache.get(reference)
        if cached is not None and cached[0] > now:
            return cached[1]

    def cache(value: dict[str, Any] | None) -> dict[str, Any] | None:
        ttl = (
            PERSONAL_CREDENTIAL_CACHE_POSITIVE_TTL_SECONDS
            if value is not None
            else PERSONAL_CREDENTIAL_CACHE_NEGATIVE_TTL_SECONDS
        )
        with _personal_credential_cache_lock:
            _personal_credential_cache[reference] = (time.monotonic() + ttl, value)
        return value

    request = urllib.request.Request(
        f"{base}/{reference}",
        headers={"Authorization": f"Bearer {token}"},
    )
    try:
        with urllib.request.urlopen(
            request, timeout=PERSONAL_CREDENTIAL_BROKER_TIMEOUT_SECONDS
        ) as response:
            payload = json.loads(response.read(64 * 1024).decode("utf-8"))
    except Exception as error:
        audit("personal_credential_unavailable", error=type(error).__name__)
        return cache(None)
    if not isinstance(payload, dict):
        return cache(None)
    provider = str(payload.get("provider") or "").strip().lower()
    credential = str(payload.get("credential") or "").strip()
    if not provider or not credential:
        return cache(None)
    return cache({
        "provider": provider,
        "credential": credential,
        "defaultModel": payload.get("defaultModel"),
    })


class PersonalRoutingUnavailable(Exception):
    """Raised when a model_source=='personal' route cannot be safely proxied.

    The caller must fail the request closed (503) — never fall back to
    company sponsorship silently, which would spend company money on a
    request the user believes is billed to their own key.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def resolve_personal_upstream(
    route: dict[str, Any], allowed_hosts: set[str]
) -> tuple[str, tuple[str, str], dict[str, str]]:
    """Resolve a personal-source route to (provider, (host, base_path), headers).

    Raises PersonalRoutingUnavailable when: the broker credential can't be
    resolved (broker down / key removed), the provider isn't wired for v1
    (anthropic/google are stored-but-unrouted), or the provider's upstream
    host fails the same allowlist the company upstream is validated against.
    """
    resolved = resolve_personal_credential(route.get("broker_reference"))
    if resolved is None or resolved["provider"] not in PERSONAL_PROVIDER_UPSTREAMS:
        raise PersonalRoutingUnavailable(
            "unresolved" if resolved is None else "provider_unsupported"
        )
    provider = str(resolved["provider"])
    upstream = PERSONAL_PROVIDER_UPSTREAMS[provider]
    if upstream[0].lower() not in allowed_hosts:
        raise PersonalRoutingUnavailable("upstream_not_allowlisted")
    return provider, upstream, personal_provider_headers(str(resolved["credential"]))


class ModelGatewayHandler(BaseHTTPRequestHandler):
    server_version = "HawalaModelGateway/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *_args: Any) -> None:
        return

    def json_error(self, status: int, message: str) -> None:
        body = json.dumps({"error": {"message": message, "type": "gateway_error"}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def json_response(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def bearer_token(self) -> str:
        authorization = self.headers.get("Authorization", "")
        return authorization[7:].strip() if authorization.startswith("Bearer ") else ""

    def do_GET(self) -> None:  # noqa: N802
        self.proxy()

    def do_POST(self) -> None:  # noqa: N802
        self.proxy()

    def proxy(self) -> None:
        started = time.monotonic()
        path = urllib.parse.urlsplit(self.path).path
        if path == "/health" and self.command == "GET":
            try:
                CONFIG.routes.load()
            except Exception:
                self.json_error(503, "Model gateway is not ready.")
                return
            self.json_response(200, {"status": "ok"})
            return
        if (self.command, path) not in ALLOWED_REQUESTS:
            self.json_error(404, "This model endpoint is not allowed.")
            return
        # A decision request is company-paid by construction and carries no
        # selectable model, so it skips the personal-custody branch entirely.
        # Runtime authentication and the per-runtime rate limit still apply.
        is_decision = path in {DECISION_PATH, BROWSER_DECISION_PATH}
        is_browser_service = path in {BROWSER_DECISION_PATH, BROWSER_TEXT_PATH}

        route_store = CONFIG.browser_routes if is_browser_service and CONFIG.browser_routes is not None else CONFIG.routes
        route = route_store.resolve(self.bearer_token())
        if not route:
            self.json_error(401, "Invalid runtime model credential.")
            return
        # Shared browser infrastructure has its own company service identity.
        # Never use a personal runtime's key, allowance or spend attribution.
        if is_browser_service and (route.get('browser_service') is not True or route.get('model_source') != 'company'):
            self.json_error(403, "A company browser service credential is required.")
            return
        # Only an authenticated runtime learns whether the decision upstream
        # is configured; an anonymous probe gets the same 401 as any path.
        if is_decision and DECISION is None:
            self.json_error(503, "The decision model is not configured.")
            return
        runtime_id = route.get("runtime_id", "unknown")
        workspace_mode = route.get("workspace_mode", "unknown")
        if is_decision:
            self.proxy_decision(path, runtime_id=runtime_id, workspace_mode=workspace_mode, started=started)
            return
        model_source = route.get("model_source")
        if model_source not in {"company", "personal"}:
            self.json_error(503, "Personal model routing is not configured yet.")
            return
        # A personal route names its key by `broker_reference`, which the
        # loopback credential broker resolves per request. There is exactly one
        # custody path on purpose: an earlier build shipped a second,
        # file-reading one alongside it, and the two provider lists drifted
        # until DeepSeek was storable but unroutable.
        upstream_override: tuple[str, str] | None = None  # (host, base_path)
        headers_override: dict[str, str] | None = None
        provider_override: str | None = None
        # True only once the owner's own key is what actually pays for this
        # request. A personal route that falls back to company sponsorship
        # stays False, so company spend views never absorb personal usage and
        # personal views never claim spend the company paid for.
        personal_paid = False
        content_length = int(self.headers.get("Content-Length", "0") or 0)
        if content_length < 0 or content_length > MAX_BODY_BYTES:
            self.json_error(413, "Model request is too large.")
            return
        body = self.rfile.read(content_length) if content_length else None
        # A decision body names no selectable model, so its (largest) payload
        # is not parsed just to read one.
        requested_model = None if is_decision else request_body_model(body)
        # A personal route that explicitly names a company-paid model id
        # (the UI labels openai-codex/* as "Company") is deliberately
        # company-paid traffic: route it through the company upstream and
        # meter it as company spend, never through the member's own key.
        # Everything else on a personal route keeps the fail-closed personal
        # custody path below.
        company_model_request = bool(
            requested_model
            and (
                requested_model.startswith(COMPANY_MODEL_ID_PREFIX)
                # The company default is company-paid only when it is itself a
                # company-prefixed id. A personal BYO default (e.g.
                # deepseek-v4-flash) must route through the owner's own key —
                # otherwise it would be sent to the company upstream and fail.
                or (
                    requested_model == CONFIG.company_default_model
                    and CONFIG.company_default_model.startswith(COMPANY_MODEL_ID_PREFIX)
                )
            )
        )
        if model_source == "personal" and not company_model_request and not is_decision:
            # Fail closed, never through: a personal route the gateway cannot
            # resolve a personal key for must NOT reach the company upstream,
            # or the company key silently starts paying for a route the owner
            # was told is theirs — the one thing this boundary exists to stop.
            if not route.get("broker_reference"):
                audit(
                    "model.personal_routing_unavailable",
                    runtime_id=runtime_id,
                    workspace_mode=workspace_mode,
                    reason="no_broker_reference",
                )
                self.json_error(503, PERSONAL_ROUTING_UNAVAILABLE_MESSAGE)
                return
            try:
                provider_override, upstream_override, headers_override = resolve_personal_upstream(
                    route, CONFIG.allowed_hosts
                )
            except PersonalRoutingUnavailable as unavailable:
                audit(
                    "model.personal_routing_unavailable",
                    runtime_id=runtime_id,
                    workspace_mode=workspace_mode,
                    reason=unavailable.reason,
                )
                self.json_error(503, PERSONAL_ROUTING_UNAVAILABLE_MESSAGE)
                return
        elif company_model_request:
            provider_override = CONFIG.provider_label
            body = strip_company_model_prefix(body, requested_model)
            audit(
                "model.personal_route_company_model",
                runtime_id=runtime_id,
                workspace_mode=workspace_mode,
                model=requested_model,
            )
        if not CONFIG.limiter.allow(runtime_id):
            self.json_error(429, "Runtime model rate limit exceeded.")
            return

        metered = LEDGER is not None and self.command == "POST" and path in METERED_PATHS
        usage_tail = b""
        response_content_type = ""
        request_headers = {
            name: value
            for name, value in self.headers.items()
            if name.lower() in FORWARDED_REQUEST_HEADERS
        }
        if upstream_override is not None:
            # Broker-resolved personal upstream. Always a public HTTPS host,
            # allowlist-checked in resolve_personal_upstream().
            request_headers.update(headers_override or {})
            upstream_host = upstream_override[0]
            upstream_port = 443
            upstream_scheme = "https"
            upstream_target = f"{upstream_override[1]}{self.path}"
            personal_paid = True
        else:
            try:
                request_headers.update(CONFIG.upstream_headers())
            except Exception:
                self.json_error(503, "Company model authentication is unavailable.")
                audit(
                    "model_auth_unavailable",
                    runtime_id=runtime_id,
                    workspace_mode=workspace_mode,
                )
                return
            upstream_host = CONFIG.upstream.hostname
            upstream_scheme = CONFIG.upstream.scheme
            upstream_port = CONFIG.upstream.port or (443 if upstream_scheme == "https" else 80)
            upstream_target = CONFIG.upstream_path("/v1/chat/completions" if path == BROWSER_TEXT_PATH else self.path)
        connection_type = (
            http.client.HTTPConnection
            if upstream_scheme == "http"
            else http.client.HTTPSConnection
        )
        connection_kwargs: dict[str, Any] = {"timeout": 300}
        if upstream_scheme == "https":
            connection_kwargs["context"] = ssl.create_default_context()
        connection = connection_type(
            upstream_host,
            upstream_port,
            **connection_kwargs,
        )
        status = 502
        response_started = False
        try:
            # One retry for connection-level failures before the upstream has
            # sent any response. A reset on the first attempt (observed on the
            # personal deepseek route) used to surface straight to the agent as
            # a 502, which then burned the agent's own retries and showed the
            # user a long "waiting" stall. Once the upstream has started
            # answering we never retry — the client already has headers.
            for attempt in (1, 2):
                try:
                    connection.request(
                        self.command,
                        upstream_target,
                        body=body,
                        headers=request_headers,
                    )
                    upstream = connection.getresponse()
                    status = upstream.status
                    break
                except (OSError, http.client.HTTPException):
                    if attempt == 2:
                        raise
                    connection.close()
                    connection = connection_type(
                        upstream_host,
                        upstream_port,
                        **connection_kwargs,
                    )
                    time.sleep(0.3)
                    audit(
                        "model_request_retry",
                        runtime_id=runtime_id,
                        workspace_mode=workspace_mode,
                        attempt=attempt,
                    )
            response_content_type = upstream.getheader("Content-Type") or ""
            self.send_response(upstream.status, upstream.reason)
            has_length = False
            for name, value in upstream.getheaders():
                if name.lower() not in FORWARDED_RESPONSE_HEADERS:
                    continue
                self.send_header(name, value)
                has_length = has_length or name.lower() == "content-length"
            self.send_header("Cache-Control", "no-store")
            if not has_length:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            response_started = True
            # read(amt) waits for amt bytes or EOF, delaying small SSE events.
            # read1 forwards available bytes without waiting for later tokens.
            while chunk := upstream.read1(64 * 1024):
                if metered:
                    usage_tail = (usage_tail + chunk)[-USAGE_TAIL_BYTES:]
                self.wfile.write(chunk)
                self.wfile.flush()
        except (OSError, http.client.HTTPException):
            if not response_started and not self.wfile.closed:
                try:
                    self.json_error(
                        502,
                        "Your model provider is unavailable."
                        if model_source == "personal"
                        else "Company model provider is unavailable.",
                    )
                except OSError:
                    pass
            else:
                self.close_connection = True
        finally:
            connection.close()
            if metered:
                assert LEDGER is not None
                found = extract_usage(usage_tail, response_content_type)
                model, prompt_tokens, completion_tokens = found or (None, None, None)
                # An unparseable usage block still counts the call — the
                # rollup renders those spend figures as approximate.
                # source reflects who PAID for the call: "personal" only when
                # the request actually went out on the user's own key. A
                # personal route that fell back to company sponsorship is
                # company spend and must not be excluded from company views.
                LEDGER.record(
                    ts=time.time(),
                    runtime_id=runtime_id,
                    workspace_mode=workspace_mode,
                    provider=provider_override or CONFIG.provider_label,
                    model=model or request_model(body),
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    latency_ms=round((time.monotonic() - started) * 1000),
                    status=status,
                    source="personal" if personal_paid else "company",
                )
            audit(
                "model_request",
                duration_ms=round((time.monotonic() - started) * 1000),
                method=self.command,
                model_source=model_source,
                path=path,
                runtime_id=runtime_id,
                status=status,
                workspace_mode=workspace_mode,
            )


    def proxy_decision(self, path: str, *, runtime_id: str, workspace_mode: str, started: float) -> None:
        """Company-paid Jev decision for any authenticated runtime.

        Personal (BYOK) routes are welcome here: a decision is not a chat
        completion, there is no personal TypeSafe key custody, and the
        company sponsors it deliberately. The ledger row says so (source
        company, provider typesafe) so spend views attribute it correctly.
        """
        if DECISION is None:
            self.json_error(503, "Decision model is not configured on this gateway.")
            audit("decision_unavailable", runtime_id=runtime_id, workspace_mode=workspace_mode)
            return
        content_length = int(self.headers.get("Content-Length", "0") or 0)
        if content_length <= 0 or content_length > DECISION_MAX_BODY_BYTES:
            self.json_error(413, "Decision request is too large.")
            return
        body = self.rfile.read(content_length)
        if not CONFIG.limiter.allow(runtime_id):
            self.json_error(429, "Runtime model rate limit exceeded.")
            return
        status = 502
        payload: bytes | None = None
        try:
            status, payload, content_type = relay_decision(body, DECISION)
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)
        except (OSError, http.client.HTTPException):
            if not self.wfile.closed:
                try:
                    self.json_error(502, "Decision model provider is unavailable.")
                except OSError:
                    pass
        finally:
            if LEDGER is not None:
                found = None
                if payload:
                    try:
                        found = _usage_fields(json.loads(payload))
                    except Exception:
                        found = None
                model, prompt_tokens, completion_tokens = found or (None, None, None)
                LEDGER.record(
                    ts=time.time(),
                    runtime_id=runtime_id,
                    workspace_mode=workspace_mode,
                    provider=DECISION.provider_label,
                    model=model or request_model(body),
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    latency_ms=round((time.monotonic() - started) * 1000),
                    status=status,
                    source="company",
                )
            audit(
                "decision_request",
                duration_ms=round((time.monotonic() - started) * 1000),
                path=path,
                runtime_id=runtime_id,
                status=status,
                workspace_mode=workspace_mode,
            )


class CodexBrokerHandler(BaseHTTPRequestHandler):
    server_version = "HawalaCodexBroker/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *_args: Any) -> None:
        return

    def json_error(self, status: int, message: str) -> None:
        body = json.dumps({"error": {"message": message, "type": "broker_error"}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        self.proxy()

    def do_POST(self) -> None:  # noqa: N802
        self.proxy()

    def proxy(self) -> None:
        started = time.monotonic()
        path = urllib.parse.urlsplit(self.path).path
        if path == "/health" and self.command == "GET":
            body = b'{"status":"ok"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if (self.command, path) not in ALLOWED_REQUESTS:
            self.json_error(404, "This model endpoint is not allowed.")
            return
        expected = f"Bearer {BROKER_CONFIG.shared_token}"
        if self.headers.get("Authorization", "") != expected:
            self.json_error(401, "Invalid broker credential.")
            return
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length < 0 or length > MAX_BODY_BYTES:
            self.json_error(413, "Model request is too large.")
            return
        body = self.rfile.read(length) if length else None
        headers = {
            name: value
            for name, value in self.headers.items()
            if name.lower() in FORWARDED_REQUEST_HEADERS
        }
        try:
            headers.update(BROKER_CONFIG.upstream_headers())
        except Exception:
            self.json_error(503, "Company Codex authentication is unavailable.")
            audit("codex_broker_auth_unavailable")
            return
        upstream_path = path[3:] if path.startswith("/v1/") else path
        if upstream_path == "/models":
            upstream_path = "/models?client_version=1.0.0"
        connection = http.client.HTTPSConnection(
            BROKER_CONFIG.upstream_host,
            443,
            timeout=300,
            context=ssl.create_default_context(),
        )
        status = 502
        response_started = False
        try:
            connection.request(
                self.command,
                f"{BROKER_CONFIG.upstream_base}{upstream_path}",
                body=body,
                headers=headers,
            )
            upstream = connection.getresponse()
            status = upstream.status
            self.send_response(upstream.status, upstream.reason)
            has_length = False
            for name, value in upstream.getheaders():
                if name.lower() not in FORWARDED_RESPONSE_HEADERS:
                    continue
                self.send_header(name, value)
                has_length = has_length or name.lower() == "content-length"
            self.send_header("Cache-Control", "no-store")
            if not has_length:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            response_started = True
            # Preserve SSE latency across the second, company-auth relay too.
            while chunk := upstream.read1(64 * 1024):
                self.wfile.write(chunk)
                self.wfile.flush()
        except (OSError, http.client.HTTPException):
            if not response_started and not self.wfile.closed:
                self.json_error(502, "Codex subscription provider is unavailable.")
            else:
                self.close_connection = True
        finally:
            connection.close()
            audit(
                "codex_broker_request",
                duration_ms=round((time.monotonic() - started) * 1000),
                method=self.command,
                path=path,
                status=status,
            )


def main() -> int:
    global CONFIG, BROKER_CONFIG, DECISION, LEDGER
    role = os.environ.get("MODEL_GATEWAY_ROLE", "gateway").strip().lower()
    if role == "codex_broker":
        BROKER_CONFIG = CodexBrokerConfig()
        host = os.environ.get("MODEL_GATEWAY_HOST", "0.0.0.0")
        port = int(os.environ.get("MODEL_GATEWAY_PORT", "8790"))
        server = ThreadingHTTPServer((host, port), CodexBrokerHandler)
        audit("codex_broker_started", host=host, port=port)
        server.serve_forever()
        return 0
    CONFIG = GatewayConfig()
    CONFIG.routes.load()
    # Optional. Without it the decision endpoint answers 503 and callers stay
    # on their model-driven path, so a missing credential degrades rather than
    # blocking the gateway everything else depends on.
    try:
        DECISION = DecisionConfig(CONFIG.allowed_hosts)
    except RuntimeError as error:
        DECISION = None
        audit("decision_upstream_unavailable", reason=str(error))
    # The broker role never meters: its traffic already passed through the
    # gateway role, and double-counting a call would double the spend figure.
    LEDGER = UsageLedger.from_environment()
    host = os.environ.get("MODEL_GATEWAY_HOST", "0.0.0.0")
    port = int(os.environ.get("MODEL_GATEWAY_PORT", "8787"))
    server = ThreadingHTTPServer((host, port), ModelGatewayHandler)
    audit("gateway_started", host=host, port=port)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"model_gateway_startup=failed type={type(error).__name__}", file=sys.stderr)
        raise
