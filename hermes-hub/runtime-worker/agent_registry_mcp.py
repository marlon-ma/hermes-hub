#!/usr/bin/env python3
"""Agent registry MCP server for one Personal runtime.

Hermes builds a private Agent by writing a SKILL.md into its own skills tree
(and a cron entry when the agent is recurring). This sidecar is the only way it
can make that agent visible in the Hub.

It runs as a separate container on the `personal-runtime` network — the runtime
container itself is read-only, capability-stripped, and holds no credentials
(see infra/runtime/compose.personal.yaml). The Supabase registrar credential
lives here and nowhere else, and the runtime this server may write for is
pinned by *this process's* environment, never by the caller. Hermes cannot ask
it to register an agent into somebody else's runtime.

Wire-up (runtime config.yaml):

    mcp_servers:
      hawala-hub:
        url: http://agent-registry:8791/mcp
        enabled: true

The Supabase side is supabase/migrations/20260806080000_runtime_agent_registrar.sql.
"""

from __future__ import annotations

from contextvars import ContextVar
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from pathlib import Path
from typing import Any

from browser_context import CONTEXT_HEADER, load_signing_key, verify_context_token

MAX_INSTRUCTIONS = 20_000
MAX_NAME = 80
MAX_DESCRIPTION = 600
MAX_TOOLSETS = 30
MAX_DOMAINS = 40
MAX_SUGGESTION_TITLE = 500
MAX_PEER_MESSAGE = 8000
MAX_PEER_MESSAGE_WAIT = 240

MAX_SUGGESTION_BODY = 20_000
MAX_SUGGESTION_REASON = 2_000
MANIFEST_SCHEMA_VERSION = 1

SLUG_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$")
TOOLSET_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
DOMAIN_PATTERN = re.compile(r"^[a-z0-9*][a-z0-9.*-]{0,251}[a-z0-9]$")
# The tail allows uppercase because the file itself is conventionally SKILL.md.
# Two shapes are legal. Agents built before profiles wrote into the runtime's
# shared skills tree; agents built now get their own profile and write inside it.
# Both stay accepted so existing registrations keep re-publishing.
SKILL_PATH_PATTERN = re.compile(
    r"^/opt/data/(?:skills|profiles/[a-z0-9][a-z0-9-]{1,62}/skills)"
    r"/[a-z0-9][A-Za-z0-9._/-]{0,190}$"
)
UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
CRON_EXPRESSION_PATTERN = re.compile(r"^[0-9A-Za-z*/,\- ?#]{1,120}$")
TIMEZONE_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9+_/-]{0,63}$")
REQUEST_ID_PATTERN = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
AUDIT_EVENT_TYPES = frozenset({"agent.registered", "agent.updated", "agent.retired"})
BROWSER_ACTIONS = frozenset({"navigate", "click", "type", "upload", "screenshot", "extract", "observe", "select_option", "press_key", "scroll", "wait", "pursue"})
BROWSER_ACTION_LEVELS = frozenset({0, 1, 2, 3})

# Per-process configuration. The sidecar serves exactly one runtime, so the
# limiter is global to this process rather than keyed by caller.
RATE_LIMIT_DEFAULT = 30  # requests per window
RATE_WINDOW_DEFAULT = 60  # seconds

logger = logging.getLogger("agent-registry")

# Per-runtime bearer for this sidecar. Isolation used to be Docker-network only:
# the MCP server bound 0.0.0.0:8791 with no request authentication at all, yet it
# holds the Supabase registrar credential — anything reaching the personal-runtime
# network could register/retire agents against it. The token is minted per runtime
# by provision-employee-runtimes.py; the Agent's own MCP client must present it as
# Authorization: Bearer <token>. Mirrors connection_broker.py: >=32 chars, compared
# with hmac.compare_digest, fail closed if unset/short.
AGENT_REGISTRY_TOKEN = os.environ.get("HERMES_AGENT_REGISTRY_TOKEN", "")


def bearer_authorized(authorization: str | None) -> bool:
    """True only when a well-configured token matches the supplied header."""
    token = AGENT_REGISTRY_TOKEN
    if not token or len(token) < 32:
        return False
    return hmac.compare_digest(authorization or "", f"Bearer {token}")


def _json_result(payload: Any) -> str:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "").strip() or str(default))
    except ValueError:
        return default


def _float_env(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "").strip() or str(default))
    except ValueError:
        return default


class RegistryError(RuntimeError):
    """A caller-visible failure. The message is safe to show to Hermes."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"{name} is required")
    return value


# ---------------------------------------------------------------------------
# Rate limiting, idempotency, and call logging
# ---------------------------------------------------------------------------


class SlidingWindowLimiter:
    """Thread-safe sliding-window rate limiter (per sidecar process)."""

    def __init__(self, limit: int, window_seconds: float) -> None:
        if limit < 1:
            raise ValueError("rate limit must be at least 1")
        self.limit = limit
        self.window_seconds = float(window_seconds)
        self._hits: deque[float] = deque()
        self._lock = threading.Lock()

    def allow(self) -> bool:
        with self._lock:
            cutoff = time.monotonic() - self.window_seconds
            while self._hits and self._hits[0] <= cutoff:
                self._hits.popleft()
            if len(self._hits) >= self.limit:
                return False
            self._hits.append(time.monotonic())
            return True


class RequestIdCache:
    """Small TTL-bounded cache of successful tool results by request_id.

    The registration RPC is idempotent on (runtime, slug), but a dropped
    response after a *successful* call would make Hermes retry and publish a
    fresh version row for an identical update. Serving a repeated request_id
    from this cache closes that retry window inside the sidecar.
    """

    def __init__(self, max_entries: int = 512, ttl_seconds: float = 900.0) -> None:
        self._max_entries = max_entries
        self._ttl_seconds = ttl_seconds
        self._entries: dict[str, tuple[float, str]] = {}
        self._lock = threading.Lock()

    def get(self, request_id: str) -> str | None:
        with self._lock:
            entry = self._entries.get(request_id)
            if entry is None:
                return None
            created_at, result = entry
            if time.monotonic() - created_at > self._ttl_seconds:
                del self._entries[request_id]
                return None
            return result

    def put(self, request_id: str, result: str) -> None:
        with self._lock:
            if len(self._entries) >= self._max_entries:
                oldest = min(self._entries, key=lambda key: self._entries[key][0])
                del self._entries[oldest]
            self._entries[request_id] = (time.monotonic(), result)


class ToolCallGuard:
    """Rate limits, dedupes, and logs every tool call without logging bodies."""

    def __init__(self, *, limit: int, window_seconds: float) -> None:
        self._limiter = SlidingWindowLimiter(limit, window_seconds)
        self._cache = RequestIdCache()

    def run(self, tool_name: str, request_id: Any, operation) -> str:
        if request_id is not None:
            if not isinstance(request_id, str) or not REQUEST_ID_PATTERN.match(request_id):
                return _json_result(
                    {
                        "ok": False,
                        "error": "invalid_argument",
                        "message": "request_id must be 1-64 characters of letters, digits, '_' or '-'.",
                    }
                )
            cached = self._cache.get(request_id)
            if cached is not None:
                return cached
        if not self._limiter.allow():
            logger.warning("tool=%s status=rate_limited", tool_name)
            return _json_result(
                {"ok": False, "error": "rate_limited", "message": "Too many requests. Try again shortly."}
            )
        started = time.monotonic()
        try:
            result = _json_result({"ok": True, "result": operation()})
            status = "ok"
        except RegistryError as error:
            result = _json_result({"ok": False, "error": error.code, "message": str(error)})
            status = f"error:{error.code}"
        logger.info(
            "tool=%s status=%s duration_ms=%d",
            tool_name,
            status,
            round((time.monotonic() - started) * 1000),
        )
        if request_id is not None and status == "ok":
            self._cache.put(request_id, result)
        return result


# ---------------------------------------------------------------------------
# Supabase
# ---------------------------------------------------------------------------


class SupabaseSession:
    """Password-grant Supabase session for the registrar account.

    Same shape as hermes_runtime_worker.SupabaseBridge: an ordinary auth user,
    not a service-role key, so row level security still applies to every call.
    Deliberately not imported from that module — this sidecar must not carry the
    job-queue surface.
    """

    def __init__(self) -> None:
        self.base_url = required("SUPABASE_URL").rstrip("/")
        self.api_key = required("SUPABASE_PUBLISHABLE_KEY")
        self.email = required("REGISTRAR_EMAIL")
        self.password = required("REGISTRAR_PASSWORD")
        self.access_token = ""
        self.refresh_token = ""
        self.expires_at = 0.0

    def _request(self, url: str, *, method: str, headers: dict[str, str], payload: Any) -> Any:
        body = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(url, data=body, method=method)
        for key, value in headers.items():
            request.add_header(key, value)
        if body is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                raw = response.read().decode() or "null"
        except urllib.error.HTTPError as error:
            detail = error.read().decode(errors="replace")[:400]
            try:
                message = json.loads(detail).get("message", "")
            except (ValueError, AttributeError):
                message = ""
            browser_errors = {
                "missing_agent_context": ("missing_agent_context", "The runtime profile context is missing; synchronize its configuration."),
                "agent_not_found": ("agent_not_found", "No active Agent installation matches the authenticated profile."),
                "agent_context_ambiguous": ("agent_context_ambiguous", "Multiple Agent installations match this profile; repair the profile mapping."),
                "agent_context_mismatch": ("agent_context_mismatch", "The requested Agent, session or action does not match the authenticated profile."),
                "Shared live view is disabled by the profile owner.": ("sharing_disabled", "Additional sharing is disabled. The owner's normal live preview does not require additional sharing."),
            }
            if message in browser_errors:
                raise RegistryError(*browser_errors[message]) from error
            raise RegistryError("supabase_error", f"Supabase returned {error.code}: {detail}") from error
        except urllib.error.URLError as error:
            raise RegistryError("supabase_unreachable", "Supabase is unreachable.") from error
        return json.loads(raw)

    def ping(self, timeout: float = 3.0) -> bool:
        """True when the Supabase host answers, False on transport failure.

        Any HTTP response — including an error status — proves connectivity, so
        only DNS/connection/timeout failures count as unhealthy.
        """
        try:
            with urllib.request.urlopen(f"{self.base_url}/auth/v1/health", timeout=timeout):
                return True
        except urllib.error.HTTPError:
            return True
        except (urllib.error.URLError, OSError):
            return False

    def authenticate(self) -> None:
        response = self._request(
            f"{self.base_url}/auth/v1/token?grant_type=password",
            method="POST",
            headers={"apikey": self.api_key},
            payload={"email": self.email, "password": self.password},
        )
        self._accept(response)

    def _accept(self, response: dict[str, Any]) -> None:
        self.access_token = response["access_token"]
        self.refresh_token = response.get("refresh_token", "")
        self.expires_at = time.time() + int(response.get("expires_in", 3600)) - 60

    def ensure_session(self) -> None:
        if self.access_token and time.time() < self.expires_at:
            return
        if not self.refresh_token:
            self.authenticate()
            return
        try:
            self._accept(
                self._request(
                    f"{self.base_url}/auth/v1/token?grant_type=refresh_token",
                    method="POST",
                    headers={"apikey": self.api_key},
                    payload={"refresh_token": self.refresh_token},
                )
            )
        except RegistryError:
            self.authenticate()

    def rpc(self, name: str, payload: dict[str, Any]) -> Any:
        self.ensure_session()
        url = f"{self.base_url}/rest/v1/rpc/{urllib.parse.quote(name)}"
        headers = {"apikey": self.api_key, "Authorization": f"Bearer {self.access_token}"}
        try:
            return self._request(url, method="POST", headers=headers, payload=payload)
        except RegistryError as error:
            if "returned 401" not in str(error):
                raise
            # The access token expired between the check and the call.
            self.access_token = ""
            self.refresh_token = ""
            self.ensure_session()
            headers["Authorization"] = f"Bearer {self.access_token}"
            return self._request(url, method="POST", headers=headers, payload=payload)


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


def _text(value: Any, field: str, *, minimum: int, maximum: int) -> str:
    if not isinstance(value, str):
        raise RegistryError("invalid_argument", f"{field} must be text.")
    cleaned = value.strip()
    if not minimum <= len(cleaned) <= maximum:
        raise RegistryError(
            "invalid_argument",
            f"{field} must be between {minimum} and {maximum} characters.",
        )
    return cleaned


def normalize_slug(value: Any) -> str:
    if not isinstance(value, str):
        raise RegistryError("invalid_argument", "slug must be text.")
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", value).strip("-").lower()
    if not SLUG_PATTERN.match(slug):
        raise RegistryError(
            "invalid_argument",
            "slug must be 3-63 characters of lowercase letters, digits, and hyphens.",
        )
    return slug


def normalize_toolsets(value: Any) -> list[str]:
    if value is None:
        raise RegistryError("invalid_argument", "toolsets is required — name the toolsets this agent uses.")
    if not isinstance(value, list):
        raise RegistryError("invalid_argument", "toolsets must be a list of toolset names.")
    if not 1 <= len(value) <= MAX_TOOLSETS:
        raise RegistryError("invalid_argument", f"toolsets must contain 1 to {MAX_TOOLSETS} entries.")
    toolsets: list[str] = []
    for entry in value:
        if not isinstance(entry, str) or not TOOLSET_PATTERN.match(entry.strip().lower()):
            raise RegistryError("invalid_argument", f"Invalid toolset name: {entry!r}.")
        normalized = entry.strip().lower()
        if normalized not in toolsets:
            toolsets.append(normalized)
    return toolsets


def normalize_domains(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise RegistryError("invalid_argument", "allowed_domains must be a list of domains.")
    if len(value) > MAX_DOMAINS:
        raise RegistryError("invalid_argument", f"allowed_domains accepts at most {MAX_DOMAINS} entries.")
    domains: list[str] = []
    for entry in value:
        if not isinstance(entry, str):
            raise RegistryError("invalid_argument", "allowed_domains entries must be text.")
        normalized = entry.strip().lower()
        # '*' is the full-trust marker: the Agent may browse any domain.
        if normalized != "*" and not DOMAIN_PATTERN.match(normalized):
            raise RegistryError("invalid_argument", f"Invalid domain: {entry!r}.")
        if normalized not in domains:
            domains.append(normalized)
    return domains


def normalize_skill_path(value: Any) -> str:
    if not isinstance(value, str):
        raise RegistryError("invalid_argument", "skill_path must be text.")
    path = value.strip()
    if ".." in path or not SKILL_PATH_PATTERN.match(path):
        raise RegistryError(
            "invalid_argument",
            "skill_path must be the SKILL.md you wrote under /opt/data/profiles/<slug>/skills/ "
            "(or /opt/data/skills/ for an agent built before profiles).",
        )
    return path


def profile_for_skill_path(skill_path: str, slug: str) -> str:
    """Derive the one runtime profile allowed to own this Agent's skill.

    Legacy agents keep using the shared runtime tree and therefore map to the
    default profile. New Agent Builder output must live in a same-named profile;
    accepting another profile would register one Agent while executing another
    profile's credentials, memory, and tools.
    """
    prefix = "/opt/data/profiles/"
    if not skill_path.startswith(prefix):
        return "default"
    profile = skill_path[len(prefix):].split("/", 1)[0]
    if profile != slug:
        raise RegistryError(
            "invalid_argument",
            "A profile-scoped skill_path must belong to the Agent's own profile.",
        )
    return profile


def normalize_cron(value: Any) -> dict[str, str] | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise RegistryError("invalid_argument", "cron must be an object with expression and timezone.")
    expression = value.get("expression")
    if not isinstance(expression, str) or not CRON_EXPRESSION_PATTERN.match(expression.strip()):
        raise RegistryError("invalid_argument", "cron.expression is not a valid schedule.")
    timezone = value.get("timezone", "UTC")
    if not isinstance(timezone, str) or not TIMEZONE_PATTERN.match(timezone.strip()):
        raise RegistryError("invalid_argument", "cron.timezone is not a valid timezone name.")
    return {"expression": expression.strip(), "timezone": timezone.strip()}


def build_manifest(
    *,
    slug: str,
    skill_path: str,
    toolsets: list[str],
    cron: dict[str, str] | None,
    allowed_domains: list[str],
) -> dict[str, Any]:
    return {
        "schema_version": MANIFEST_SCHEMA_VERSION,
        "slug": slug,
        "skill_path": skill_path,
        "toolsets": toolsets,
        "cron": cron,
        "allowed_domains": allowed_domains,
        "surfaces": ["dashboard"],
    }


# ---------------------------------------------------------------------------
# Registry operations
# ---------------------------------------------------------------------------


class AgentRegistry:
    """Hub operations Hermes can perform, scoped to one runtime.

    `runtime_id` comes from this process's environment. It is never accepted as
    a tool argument, so a compromised or confused model cannot redirect a
    registration at another employee's runtime.
    """

    def __init__(self, session: SupabaseSession | Any, runtime_id: str, hub_base_url: str = "") -> None:
        if not UUID_PATTERN.match(runtime_id):
            raise RuntimeError("HERMES_AGENT_REGISTRY_RUNTIME_ID must be a runtime UUID")
        self.session = session
        self.runtime_id = runtime_id
        self.hub_base_url = hub_base_url.rstrip("/")

    def _hub_url(self, agent_id: str) -> str:
        return f"{self.hub_base_url}/agents/{agent_id}" if self.hub_base_url else ""

    def record_audit(
        self,
        event_type: str,
        object_id: str,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        """Best-effort audit row; a failure must not fail the mutation itself."""
        if event_type not in AUDIT_EVENT_TYPES:
            raise ValueError(f"unsupported agent audit event type: {event_type}")
        try:
            self.session.rpc(
                "record_runtime_agent_audit_event",
                {
                    "target_runtime_id": self.runtime_id,
                    "target_event_type": event_type,
                    "target_object_id": object_id,
                    "target_metadata": metadata or {},
                },
            )
        except RegistryError as error:
            logger.warning("audit_write_failed code=%s", error.code)

    def register(
        self,
        *,
        name: Any,
        description: Any,
        instructions: Any,
        slug: Any,
        skill_path: Any,
        toolsets: Any,
        cron: Any = None,
        allowed_domains: Any = None,
        event_type: str = "agent.registered",
    ) -> dict[str, Any]:
        normalized_slug = normalize_slug(slug)
        normalized_skill_path = normalize_skill_path(skill_path)
        profile = profile_for_skill_path(normalized_skill_path, normalized_slug)
        manifest = build_manifest(
            slug=normalized_slug,
            skill_path=normalized_skill_path,
            toolsets=normalize_toolsets(toolsets),
            cron=normalize_cron(cron),
            allowed_domains=normalize_domains(allowed_domains),
        )
        result = self.session.rpc(
            "register_runtime_agent_definition",
            {
                "target_runtime_id": self.runtime_id,
                "target_profile": profile,
                "target_slug": normalized_slug,
                "target_name": _text(name, "name", minimum=1, maximum=MAX_NAME),
                "target_description": _text(description, "description", minimum=0, maximum=MAX_DESCRIPTION)
                if description is not None
                else "",
                "target_instructions": _text(
                    instructions, "instructions", minimum=1, maximum=MAX_INSTRUCTIONS
                ),
                "target_manifest": manifest,
            },
        )
        if not isinstance(result, dict) or "agent_id" not in result:
            raise RegistryError("registration_failed", "The Hub did not confirm the registration.")
        self.record_audit(
            event_type,
            normalized_slug,
            {"version_created": bool(result.get("version_created", False))},
        )
        return {**result, "hub_url": self._hub_url(str(result["agent_id"]))}

    def list_agents(self) -> list[dict[str, Any]]:
        result = self.session.rpc(
            "list_runtime_agent_definitions", {"target_runtime_id": self.runtime_id}
        )
        return result if isinstance(result, list) else []

    def update_agent_description(self, *, agent_id: Any, description: Any) -> dict[str, Any]:
        """Change display metadata without publishing or reactivating an agent."""
        if not isinstance(agent_id, str) or not UUID_PATTERN.fullmatch(agent_id):
            raise RegistryError("invalid_argument", "agent_id must be an agent UUID from list_agents.")
        agent_id = agent_id.lower()
        description = _text(description, "description", minimum=0, maximum=MAX_DESCRIPTION)
        result = self.session.rpc(
            "set_runtime_agent_description",
            {
                "target_runtime_id": self.runtime_id,
                "target_definition_id": agent_id,
                "target_description": description,
            },
        )
        if not isinstance(result, dict) or result.get("agent_id") != agent_id or result.get("description") != description:
            raise RegistryError("update_failed", "The Hub did not confirm the saved agent description.")
        return {**result, "projection_status": "pending", "hub_url": self._hub_url(agent_id)}

    def list_routine_profiles(self, *, execution_profile: str | None = None) -> list[dict[str, Any]]:
        """Authorized installations, resolved by the Hub rather than a skill name."""
        rows = self.session.rpc("list_runtime_routine_profiles", {"target_runtime_id": self.runtime_id})
        if not isinstance(rows, list) or any(not isinstance(row, dict) or not isinstance(row.get("profile"), str) for row in rows):
            raise RegistryError("read_failed", "The Hub did not return authorized routine profiles.")
        if execution_profile and execution_profile != "default":
            rows = [row for row in rows if row["profile"] == execution_profile]
        return rows

    def _routine_profile(self, installation_id: Any, *, execution_profile: str | None = None, write: bool = False) -> str:
        if installation_id is None and execution_profile in (None, "default"):
            return "default"
        if installation_id is not None:
            installation_id = _text(installation_id, "installation_id", minimum=36, maximum=36)
            if not UUID_PATTERN.fullmatch(installation_id):
                raise RegistryError("invalid_argument", "Use an exact installation_id from list_routine_profiles.")
        rows = self.list_routine_profiles(execution_profile=execution_profile)
        matches = [row for row in rows if (
            row.get("installation_id") == installation_id if installation_id is not None
            else row["profile"] == execution_profile
        )]
        if len(matches) != 1 or (write and matches[0].get("can_control") is not True):
            raise RegistryError("scope_denied", "This installation is not authorized for this routine operation.")
        profile = matches[0]["profile"]
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", profile):
            raise RegistryError("read_failed", "The Hub returned an invalid routine profile.")
        return profile

    def list_routines(self, *, installation_id: Any = None, execution_profile: str | None = None) -> list[dict[str, Any]]:
        """Read exact runtime/profile metadata, never another profile's same ID."""
        profile = self._routine_profile(installation_id, execution_profile=execution_profile)
        scoped = profile != "default" or installation_id is not None
        payload = {"target_runtime_id": self.runtime_id}
        if scoped:
            payload["target_profile"] = profile
        result = self.session.rpc("list_runtime_profile_routines" if scoped else "list_runtime_routines", payload)
        if not isinstance(result, list) or any(
            not isinstance(row, dict)
            or not isinstance(row.get("routine_id"), str)
            or not isinstance(row.get("description"), str)
            or (scoped and row.get("profile") != profile)
            for row in result
        ):
            raise RegistryError("read_failed", "The Hub did not return routine metadata for the selected profile.")
        return result

    def update_routine_description(self, *, routine_id: Any, description: Any,
                                   installation_id: Any = None, execution_profile: str | None = None) -> dict[str, Any]:
        """Change scoped display metadata without touching its scheduler."""
        routine_id = _text(routine_id, "routine_id", minimum=1, maximum=128)
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", routine_id):
            raise RegistryError("invalid_argument", "routine_id must be an exact ID from list_routines.")
        description = _text(description, "description", minimum=0, maximum=MAX_DESCRIPTION)
        profile = self._routine_profile(installation_id, execution_profile=execution_profile, write=True)
        scoped = profile != "default" or installation_id is not None
        payload = {"target_runtime_id": self.runtime_id, "target_routine_id": routine_id,
                   "target_description": description}
        if scoped:
            payload["target_profile"] = profile
        result = self.session.rpc("set_runtime_profile_routine_description" if scoped else "set_runtime_routine_description", payload)
        if (not isinstance(result, dict) or result.get("routine_id") != routine_id
                or result.get("description") != description or (scoped and result.get("profile") != profile)):
            raise RegistryError("update_failed", "The Hub did not confirm the saved routine description in the selected profile.")
        return result

    def retire(self, *, slug: Any, reason: Any = "") -> dict[str, Any]:
        normalized_slug = normalize_slug(slug)
        scoped_slug = self._resolve_scoped_slug(normalized_slug)
        normalized_reason = _text(reason or "", "reason", minimum=0, maximum=500)
        result = self.session.rpc(
            "retire_runtime_agent_definition",
            {
                "target_runtime_id": self.runtime_id,
                # The Hub stores agents under a runtime-scoped slug; resolve the
                # caller's plain slug against what this runtime actually owns so
                # Hermes never has to know about the scoping suffix.
                "target_slug": scoped_slug,
                "target_reason": normalized_reason,
            },
        )
        if not isinstance(result, dict):
            raise RegistryError("retire_failed", "The Hub did not confirm the retirement.")
        self.record_audit("agent.retired", scoped_slug, {"reason": normalized_reason})
        return result

    def _resolve_scoped_slug(self, slug: str) -> str:
        prefix = f"{slug[:53]}-"
        for entry in self.list_agents():
            candidate = entry.get("slug")
            if isinstance(candidate, str) and candidate.startswith(prefix):
                return candidate
        raise RegistryError("not_found", f"No agent named {slug!r} is registered for this runtime.")

    def _sender_slug(self, sender: Any) -> str:
        """The calling Agent's slug. One sidecar serves every profile on the
        runtime, so the caller names itself; when the runtime hosts exactly one
        Agent the name is implied."""
        if isinstance(sender, str) and sender.strip():
            return normalize_slug(sender)
        agents = [row for row in self.list_agents() if isinstance(row, dict) and isinstance(row.get("slug"), str)]
        if len(agents) == 1:
            return normalize_slug(agents[0]["slug"])
        raise RegistryError(
            "invalid_argument",
            "Pass sender = your own Agent slug (the profile you run as); this runtime hosts more than one Agent.",
        )

    def send_agent_message(
        self,
        *,
        recipient: Any,
        message: Any,
        sender: Any = "",
        wait_seconds: Any = 60,
        request_id: Any = None,
        sleep: Any = time.sleep,
    ) -> dict[str, Any]:
        """Message another Agent through the Hub and wait briefly for its reply.

        The Hub resolves the recipient (own Agent, an Agent shared with the
        owner, or a company Agent), the target runtime's worker posts the
        message into that Agent's Bot Chat session, and the reply lands on the
        same row. Past the wait budget the call returns pending with the id;
        agent_message_status picks the reply up later.
        """
        try:
            wait = int(wait_seconds)
        except (TypeError, ValueError):
            raise RegistryError("invalid_argument", "wait_seconds must be a number.")
        wait = max(0, min(wait, MAX_PEER_MESSAGE_WAIT))
        result = self.session.rpc(
            "enqueue_agent_peer_message",
            {
                "target_runtime_id": self.runtime_id,
                "target_sender_slug": self._sender_slug(sender),
                "target_sender_installation_id": None,
                "target_recipient": _text(recipient, "recipient", minimum=1, maximum=120),
                "target_body": _text(message, "message", minimum=1, maximum=MAX_PEER_MESSAGE),
                "target_idempotency_key": _text(request_id or "", "request_id", minimum=0, maximum=200) or None,
            },
        )
        if not isinstance(result, dict) or not isinstance(result.get("message_id"), str):
            raise RegistryError("request_failed", "The Hub did not accept the message.")
        message_id = result["message_id"]
        deadline = time.monotonic() + wait
        status: dict[str, Any] = {"status": "queued"}
        while True:
            status = self.session.rpc(
                "agent_peer_message_status",
                {"target_runtime_id": self.runtime_id, "target_message_id": message_id},
            )
            if not isinstance(status, dict):
                status = {"status": "unknown"}
            if status.get("status") in ("succeeded", "failed") or time.monotonic() >= deadline:
                break
            sleep(3.0)
        return {
            "message_id": message_id,
            "recipient": result.get("recipient"),
            "recipient_name": result.get("recipient_name"),
            "status": status.get("status"),
            "reply": status.get("reply"),
            "error": status.get("error_message"),
            "next": None if status.get("status") in ("succeeded", "failed") else
                "The recipient is still working. Call agent_message_status with this message_id to read the reply later.",
        }

    def agent_message_status(self, *, message_id: Any) -> dict[str, Any]:
        status = self.session.rpc(
            "agent_peer_message_status",
            {"target_runtime_id": self.runtime_id, "target_message_id": _text(message_id, "message_id", minimum=36, maximum=36)},
        )
        if not isinstance(status, dict):
            raise RegistryError("request_failed", "The Hub did not return that message.")
        return status

    def suggest_task(
        self,
        *,
        title: Any,
        body: Any = "",
        assignee: Any = "",
        reason: Any = "",
        conversation_id: Any = "",
        request_id: Any = None,
    ) -> dict[str, Any]:
        """File a task proposal for the owner to accept or dismiss.

        This does NOT create a card. The Hub holds the suggestion until the
        person accepts it, and the card is then created under their name. The
        owner is resolved from this runtime inside the RPC, so a suggestion can
        never land in someone else's queue.
        """
        result = self.session.rpc(
            "suggest_runtime_task",
            {
                "target_runtime_id": self.runtime_id,
                "target_title": _text(title, "title", minimum=1, maximum=MAX_SUGGESTION_TITLE),
                "target_body": _text(body or "", "body", minimum=0, maximum=MAX_SUGGESTION_BODY),
                "target_assignee": _text(assignee or "", "assignee", minimum=0, maximum=MAX_NAME),
                "target_source_conversation_id": _text(
                    conversation_id or "", "conversation_id", minimum=0, maximum=200
                ),
                "target_reason": _text(reason or "", "reason", minimum=0, maximum=MAX_SUGGESTION_REASON),
                "target_idempotency_key": _text(
                    request_id or "", "request_id", minimum=0, maximum=200
                ),
            },
        )
        suggestion_id = result if isinstance(result, str) else None
        if not suggestion_id:
            raise RegistryError("suggest_failed", "The Hub did not confirm the suggestion.")
        return {"suggestion_id": suggestion_id, "status": "awaiting_owner"}


# ---------------------------------------------------------------------------
# Browser control (agent-driven browser sessions)
# ---------------------------------------------------------------------------


class BrowserBroker:
    """Agent-side browser control through the runtime's pinned registrar.

    The registrar credential already proves "this process may act for exactly
    one runtime" (see AgentRegistry), so browser sessions and actions are
    scoped the same way: the runtime id comes from this process's environment
    and is never accepted as a tool argument. All policy checks (domain
    allowlist, action level, session ownership) run server-side in the RPCs.
    """

    def __init__(self, session: SupabaseSession | Any, runtime_id: str, *, profile_provider=None) -> None:
        if not UUID_PATTERN.match(runtime_id):
            raise RuntimeError("HERMES_AGENT_REGISTRY_RUNTIME_ID must be a runtime UUID")
        self.session = session
        self.runtime_id = runtime_id
        self.profile_provider = profile_provider or (lambda: None)

    def profile(self) -> str:
        profile = self.profile_provider()
        if not profile:
            raise RegistryError("missing_agent_context", "Browser execution identity is not configured for this profile. The runtime configuration must be synchronized; do not guess an Agent slug.")
        return profile

    def _installation(self, agent_slug=None, installation_id=None) -> str:
        supplied = self._optional_uuid(installation_id, "installation_id")
        resolved = self.session.rpc("browser_installation_for_profile", {
            "target_runtime_id": self.runtime_id,
            "target_profile": self.profile(),
            "target_slug": self._optional_slug(agent_slug),
            "target_installation_id": supplied,
        })
        if not isinstance(resolved, str) or not UUID_PATTERN.fullmatch(resolved):
            raise RegistryError("agent_not_found", "No unique Agent installation matches this authenticated profile.")
        if supplied and supplied != resolved:
            raise RegistryError("agent_context_mismatch", "The requested Agent does not match this authenticated profile.")
        return resolved

    @staticmethod
    def _uuid(value: Any, field: str) -> str:
        if not isinstance(value, str) or not UUID_PATTERN.match(value):
            raise RegistryError("invalid_argument", f"{field} must be a UUID.")
        return value

    @staticmethod
    def _optional_uuid(value: Any, field: str) -> str | None:
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        return BrowserBroker._uuid(value, field)

    @staticmethod
    def _optional_slug(value: Any) -> str | None:
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        return _text(value, "agent_slug", minimum=1, maximum=80)

    def request_session(
        self,
        *,
        domain: Any,
        action: Any,
        action_level: Any,
        agent_slug: Any = None,
        installation_id: Any = None,
        browser_profile_id: Any = None,
        request_shared_live_view: Any = False,
        use_own_chrome: Any = False,
    ) -> dict[str, Any]:
        normalized_domain = _text(domain, "domain", minimum=1, maximum=255)
        normalized_action = _text(action, "action", minimum=1, maximum=160)
        if not isinstance(action_level, int) or isinstance(action_level, bool) or action_level not in BROWSER_ACTION_LEVELS:
            raise RegistryError("invalid_argument", "action_level must be 0, 1, 2 or 3.")
        if not isinstance(request_shared_live_view, bool):
            raise RegistryError("invalid_argument", "request_shared_live_view must be true or false.")
        if not isinstance(use_own_chrome, bool):
            raise RegistryError("invalid_argument", "use_own_chrome must be true or false.")
        installation = self._installation(agent_slug, installation_id)
        session_id = self.session.rpc(
            "request_browser_session_for_runtime",
            {
                "target_runtime_id": self.runtime_id,
                "target_slug": None,
                "target_installation_id": installation,
                "target_domain": normalized_domain,
                "target_action": normalized_action,
                "target_action_level": action_level,
                "target_request_shared_live_view": request_shared_live_view,
                "target_browser_profile_id": self._optional_uuid(browser_profile_id, "browser_profile_id"),
                "target_provider": "agent_browser" if use_own_chrome else "steel",
            },
        )
        if not isinstance(session_id, str) or not UUID_PATTERN.match(session_id):
            raise RegistryError("request_failed", "The Hub did not confirm the browser session.")
        return {
            "session_id": session_id,
            "status": "queued",
            "domain": normalized_domain,
            "provider": "agent_browser" if use_own_chrome else "steel",
            "message": (
                "The browser session is starting in the isolated browser."
                if not use_own_chrome
                else "The browser session will start in your Chrome shortly."
            ),
        }

    def execute(
        self,
        *,
        session_id: Any,
        action: Any,
        args: Any = None,
        agent_slug: Any = None,
        installation_id: Any = None,
        poll_timeout: float = 50.0,
    ) -> dict[str, Any]:
        session_uuid = self._uuid(session_id, "session_id")
        if action not in BROWSER_ACTIONS:
            raise RegistryError(
                "invalid_argument",
                f"Unsupported browser action {action!r}; use one of {sorted(BROWSER_ACTIONS)}.",
            )
        if args is None:
            args = {}
        if not isinstance(args, dict):
            raise RegistryError("invalid_argument", "args must be an object.")
        args_ceiling = 3_145_728 if action == "upload" else 16_384
        if len(json.dumps(args, ensure_ascii=False).encode("utf-8")) > args_ceiling:
            raise RegistryError("invalid_argument", "Browser action arguments exceed the size limit.")
        installation = self._installation(agent_slug, installation_id)
        action_id = self.session.rpc(
            "request_browser_action",
            {
                "target_runtime_id": self.runtime_id,
                "target_slug": None,
                "target_installation_id": installation,
                "target_session_id": session_uuid,
                "target_action": action,
                "target_args": args,
            },
        )
        if not isinstance(action_id, str) or not UUID_PATTERN.match(action_id):
            raise RegistryError("request_failed", "The Hub did not confirm the browser action.")
        pending = {
            "status": "pending",
            "session_id": session_uuid,
            "action_id": action_id,
            "message": (
                "The action's completion is not yet confirmed. Wait a few seconds, then call "
                "browser_action_result with this session_id and action_id. Do not execute the action again."
            ),
        }
        deadline = time.monotonic() + poll_timeout
        poll_interval = 0.25
        while time.monotonic() < deadline:
            try:
                status = self.action_result(session_id=session_uuid, action_id=action_id)
            except (RegistryError, OSError, json.JSONDecodeError) as error:
                if isinstance(error, RegistryError) and error.code not in {"supabase_error", "supabase_unreachable", "request_failed"}:
                    raise
                # Enqueue already succeeded. A failed observation must retain
                # its recovery handle rather than inviting a duplicate click.
                return {**pending, "poll_error": "result_unavailable"}
            if isinstance(status, dict) and status.get("status") in ("succeeded", "failed", "denied"):
                return status
            remaining = deadline - time.monotonic()
            if remaining > 0:
                time.sleep(min(poll_interval, remaining))
            poll_interval = min(poll_interval * 2, 1.0)
        return pending

    def pursue(self, *, session_id, goal, max_steps=15, agent_slug=None, installation_id=None):
        goal = _text(goal, "goal", minimum=1, maximum=8000)
        if type(max_steps) is not int or not 1 <= max_steps <= 40:
            raise RegistryError("invalid_argument", "max_steps must be an integer from 1 to 40.")
        return self.execute(session_id=session_id, action="pursue",
                            args={"goal": goal, "max_steps": max_steps},
                            agent_slug=agent_slug, installation_id=installation_id)

    def status(self, *, session_id: Any) -> dict[str, Any]:
        session_uuid = self._uuid(session_id, "session_id")
        result = self.session.rpc(
            "browser_session_status_for_profile",
            {"target_runtime_id": self.runtime_id, "target_profile": self.profile(), "target_session_id": session_uuid},
        )
        if not isinstance(result, dict):
            raise RegistryError("request_failed", "The Hub did not return browser session status.")
        return result

    def action_result(self, *, session_id: Any, action_id: Any) -> dict[str, Any]:
        result = self.session.rpc("browser_action_result_for_profile", {
            "target_runtime_id": self.runtime_id,
            "target_profile": self.profile(),
            "target_session_id": self._uuid(session_id, "session_id"),
            "target_action_id": self._uuid(action_id, "action_id"),
        })
        if not isinstance(result, dict):
            raise RegistryError("request_failed", "The Hub did not return browser action status.")
        return result


def render_browser_result(raw: str):
    """Convert only a successful screenshot, after guard/cache, into MCP media."""
    payload = json.loads(raw)
    outcome = payload.get("result") if isinstance(payload, dict) else None
    observation = outcome.get("result") if isinstance(outcome, dict) else None
    if not payload.get("ok") or not isinstance(observation, dict) or outcome.get("status") != "succeeded" or "screenshot_base64" not in observation:
        return raw
    encoded = observation.get("screenshot_base64")
    try:
        if not isinstance(encoded, str) or len(encoded) > 2_000_000:
            raise ValueError
        image = base64.b64decode(encoded, validate=True)
        if observation.get("format") != "jpeg" or not image.startswith(b"\xff\xd8\xff"):
            raise ValueError
    except (ValueError, TypeError):
        return _json_result({"ok": False, "error": "invalid_screenshot", "message": "The browser returned an invalid screenshot."})
    from mcp.types import CallToolResult, ImageContent, TextContent
    metadata = {key: value for key, value in observation.items() if key in {
        "format", "bytes", "url", "page_id", "width", "height", "timings_ms",
    }}
    if observation.get("screenshot_scope") in {"viewport", "full_page"}:
        metadata["screenshot_scope"] = observation["screenshot_scope"]
    for key in ("full_page", "requested_full_page"):
        if isinstance(observation.get(key), bool):
            metadata[key] = observation[key]
    if observation.get("downgrade_reason") == "image_size_budget":
        metadata["downgrade_reason"] = "image_size_budget"
    if isinstance(metadata.get("url"), str):
        metadata["url"] = metadata["url"][:500]
    compact = {key: value for key, value in outcome.items() if key in {
        "id", "action", "status", "created_at", "started_at", "completed_at",
    }}
    compact["result"] = metadata
    compact["image_delivered"] = True
    compact["observation_validity"] = "unverified"
    return CallToolResult(content=[
        TextContent(type="text", text=_json_result({"ok": True, "result": compact})),
        ImageContent(type="image", data=encoded, mimeType="image/jpeg"),
    ])


# ---------------------------------------------------------------------------
# MCP surface
# ---------------------------------------------------------------------------


def build_server(registry: AgentRegistry, *, host: str, port: int):
    """Wire the registry onto a FastMCP streamable-HTTP server.

    Imported lazily so the validation and Supabase logic above stays testable
    on hosts without the `mcp` package.
    """
    global MCPContext  # The SDK resolves postponed tool annotations in module globals.
    try:
        from mcp.server.fastmcp import FastMCP, Context as MCPContext
        sdk2 = False
    except ImportError:
        from mcp.server.mcpserver import MCPServer as FastMCP, Context as MCPContext
        sdk2 = True

    transport = {} if sdk2 else {"host": host, "port": port, "streamable_http_path": "/mcp"}
    server = FastMCP(
        "hawala-hub",
        instructions=(
            "Register the Agents you build into the Hawala Hub. Write the agent's "
            "SKILL.md into the agent's own profile directory "
            "(/opt/data/profiles/<slug>/skills/) first, then call register_agent so "
            "the person you are building it for can see, share, and govern it from "
            "the dashboard. You can also open policy-governed browser sessions "
            "(browser_request_session), drive them with structured actions "
            "(browser_execute) or a bounded goal (browser_pursue), and check session status (browser_status).\n\n"
            "For description-only edits, use update_agent_description with an ID "
            "from list_agents, or update_routine_description with an ID from "
            "list_routines. These save display metadata without changing skills, "
            "instructions, schedules, or activation status.\n\n"
            "Dispatch: when a conversation turns up work that outlives the chat, "
            "use suggest_task to propose it rather than silently creating a card. "
            "Answer directly whenever you can answer directly — most turns are not "
            "tasks, and an unasked-for suggestion costs the person attention."
        ),
        **transport,
        # Request bodies carry the agent's instructions, which can restate
        # private context. Keep them out of the container logs.
        log_level="WARNING",
    )

    guard = ToolCallGuard(
        limit=_int_env("HERMES_AGENT_REGISTRY_RATE_LIMIT", RATE_LIMIT_DEFAULT),
        window_seconds=_float_env("HERMES_AGENT_REGISTRY_RATE_WINDOW", RATE_WINDOW_DEFAULT),
    )
    server._hub_host, server._hub_port, server._hub_sdk2 = host, port, sdk2
    call_profile = ContextVar("browser_call_profile", default=None)
    browser = BrowserBroker(registry.session, registry.runtime_id, profile_provider=call_profile.get)

    def metadata_call(name, target_id, description, request_id, operation):
        if request_id is not None:
            if not isinstance(request_id, str) or not REQUEST_ID_PATTERN.fullmatch(request_id):
                return _json_result({"ok": False, "error": "invalid_argument", "message": "Invalid request_id."})
            # A repeated key for another tool, object, or edited value must not
            # return a cached success for an unrelated description.
            request_id = hashlib.sha256(json.dumps(
                [registry.runtime_id, name, target_id, description, request_id],
                ensure_ascii=False,
            ).encode()).hexdigest()
        return guard.run(name, request_id, operation)

    def browser_call(name, request_id, operation, *, ctx, media=False, readonly=False):
        # SDK-injected Context belongs to this tools/call, not initialize. Set
        # only for this synchronous invocation; reset even on errors/cache hits.
        request = getattr(getattr(ctx, "request_context", None), "request", None)
        profile = getattr(getattr(request, "state", None), "browser_profile", None)
        marker = call_profile.set(profile)
        try:
            try:
                profile = browser.profile()
            except RegistryError as error:
                return _json_result({"ok": False, "error": error.code, "message": str(error)})
            if request_id is not None:
                if not isinstance(request_id, str) or not REQUEST_ID_PATTERN.fullmatch(request_id):
                    return _json_result({"ok": False, "error": "invalid_argument", "message": "Invalid request_id."})
                request_id = hashlib.sha256(f"{registry.runtime_id}:{profile}:{name}:{request_id}".encode()).hexdigest()
            # Read-only status must remain fresh even when a request id repeats.
            raw = guard.run(name, None if readonly else request_id, operation)
            return render_browser_result(raw) if media else raw
        finally:
            call_profile.reset(marker)

    @server.tool()
    def register_agent(
        name: str,
        description: str,
        instructions: str,
        slug: str,
        skill_path: str,
        toolsets: list[str],
        cron: dict | None = None,
        allowed_domains: list[str] | None = None,
        request_id: str | None = None,
    ) -> str:
        """Register an Agent you just built so it appears in the Hawala Hub.

        Call this after you have written the agent's SKILL.md (and set up its
        cron entry, if it runs on a schedule). Re-calling with the same slug
        updates the existing agent instead of creating a duplicate.

        Args:
            name: Human name for the agent, as the owner would refer to it.
            description: One or two sentences on what it owns.
            instructions: The agent's operating instructions — what it does,
                what good output looks like, and when it must ask first.
            slug: Lowercase identifier, matching the SKILL.md directory name.
            skill_path: Absolute path to the SKILL.md you wrote, under
                /opt/data/skills/.
            toolsets: Toolset names the agent uses, e.g. ["web", "x_search"].
            cron: {"expression": "0 9 * * *", "timezone": "Europe/Berlin"} for a
                recurring agent, or omit for an on-demand one.
            allowed_domains: Domains the agent may open, when it uses a browser.
            request_id: Optional caller-supplied idempotency key. Re-sending
                the same request_id after a successful call returns the first
                response instead of publishing a duplicate version.
        """
        return guard.run(
            "register_agent",
            request_id,
            lambda: registry.register(
                name=name,
                description=description,
                instructions=instructions,
                slug=slug,
                skill_path=skill_path,
                toolsets=toolsets,
                cron=cron,
                allowed_domains=allowed_domains,
                event_type="agent.registered",
            )
        )

    @server.tool()
    def send_agent_message(
        recipient: str,
        message: str,
        sender: str = "",
        wait_seconds: int = 60,
        request_id: str | None = None,
    ) -> str:
        """Send a message to another Agent and get its reply.

        Use this to ask a teammate Agent a question, hand it context, or
        request something only it can do — the way you would DM a colleague.
        The recipient reads it in its own Bot Chat session with you named as
        the sender, and its answer comes back here. It can be one of the
        owner's own Agents, an Agent shared with the owner, or a company Agent;
        `list_agents` shows who is reachable.

        This is a conversation, not dispatch: for durable, multi-step work
        that the owner should see on the board, use `kanban_create` instead.

        Args:
            recipient: The Agent's slug (from list_agents) or id.
            message: What you want to say or ask. Be complete — the recipient
                does not see this conversation.
            sender: Your own Agent slug (the profile you run as). Required when
                this runtime hosts more than one Agent.
            wait_seconds: How long to wait for the reply before returning
                pending (0–240). Long questions may take longer than the wait;
                call agent_message_status with the returned message_id later.
            request_id: Stable key so a retry does not send the message twice.
        """
        return guard.run(
            "send_agent_message",
            request_id,
            lambda: registry.send_agent_message(
                recipient=recipient, message=message, sender=sender, wait_seconds=wait_seconds, request_id=request_id,
            ),
        )

    @server.tool()
    def agent_message_status(message_id: str, request_id: str | None = None) -> str:
        """Read the reply to a message you sent with send_agent_message.

        Args:
            message_id: The message_id send_agent_message returned.
            request_id: Optional caller-supplied idempotency key.
        """
        return guard.run(
            "agent_message_status",
            request_id,
            lambda: registry.agent_message_status(message_id=message_id),
        )

    @server.tool()
    def suggest_task(
        title: str,
        body: str = "",
        reason: str = "",
        assignee: str = "",
        conversation_id: str = "",
        request_id: str | None = None,
    ) -> str:
        """Propose durable work to the person, for them to accept or dismiss.

        This does NOT create a card and nothing runs. The suggestion appears on
        their Tasks board as "Saad suggests"; if they accept, the card is
        created under their name with you recorded as the suggester.

        WHEN TO USE THIS — be conservative. Most turns are not tasks:
          * Answer it now if you can answer it now. A question you can settle in
            this reply is never a task.
          * Suggest a task when the work is durable and independent of this
            conversation: it will take a while, it should survive this chat, or
            it needs to happen later or repeatedly.
          * If you are unsure, answer first and offer — "want me to put that on
            your board?" — rather than filing a suggestion they did not ask for.
          * Never suggest the same work twice: pass a stable request_id so a
            retry collapses instead of stacking.

        Args:
            title: What to do, starting with a verb, no timing words.
            body: The full request, written as if the person wrote it for
                whoever picks the card up.
            reason: One line on why you think this is worth doing — shown to
                the person while they decide.
            assignee: The agent profile that should own it, if a specific one
                should. Leave empty to let the board decide.
            conversation_id: The conversation this came out of, so the person
                can find their way back to it.
            request_id: Stable key for this proposal; re-sending it updates the
                existing suggestion instead of creating another.
        """
        return guard.run(
            "suggest_task",
            request_id,
            lambda: registry.suggest_task(
                title=title,
                body=body,
                assignee=assignee,
                reason=reason,
                conversation_id=conversation_id,
                request_id=request_id,
            ),
        )

    @server.tool()
    def update_agent(
        slug: str,
        name: str,
        description: str,
        instructions: str,
        skill_path: str,
        toolsets: list[str],
        cron: dict | None = None,
        allowed_domains: list[str] | None = None,
        request_id: str | None = None,
    ) -> str:
        """Publish a new version of an Agent you already registered.

        Same arguments as register_agent. Use this after editing an agent's
        SKILL.md so the Hub shows what the agent actually does now.
        For description-only edits, use update_agent_description instead.
        """
        return guard.run(
            "update_agent",
            request_id,
            lambda: registry.register(
                name=name,
                description=description,
                instructions=instructions,
                slug=slug,
                skill_path=skill_path,
                toolsets=toolsets,
                cron=cron,
                allowed_domains=allowed_domains,
                event_type="agent.updated",
            )
        )

    @server.tool()
    def list_agents(request_id: str | None = None) -> str:
        """List the Agents registered for this runtime, with their manifests."""
        return guard.run("list_agents", None, registry.list_agents)

    @server.tool()
    def update_agent_description(agent_id: str, description: str, request_id: str | None = None) -> str:
        """Edit only the description displayed for an existing Agent in the Hub.

        Use the exact agent_id returned by list_agents or the current Agent page.
        description is at most 600 characters; an empty string clears it.
        This does not change instructions, skills, versions, permissions, browser
        policy, or activation status. Do not call update_agent or edit SKILL.md
        for a description-only request. Report success only after this confirms
        the saved description.
        """
        return metadata_call("update_agent_description", agent_id, description, request_id,
            lambda: registry.update_agent_description(agent_id=agent_id, description=description))

    def routine_execution_profile(ctx):
        request = getattr(getattr(ctx, "request_context", None), "request", None)
        return getattr(getattr(request, "state", None), "browser_profile", None)

    @server.tool()
    def list_routine_profiles(request_id: str | None = None, ctx: MCPContext = None) -> str:
        """List authorized routine installations with opaque installation_id values.

        Use these IDs to select an installed Agent's routines. Never use a skill,
        title, slug, or caller-supplied filesystem path as installation identity.
        """
        return guard.run("list_routine_profiles", None,
            lambda: registry.list_routine_profiles(execution_profile=routine_execution_profile(ctx)))

    @server.tool()
    def list_routines(request_id: str | None = None, installation_id: str | None = None,
                      ctx: MCPContext = None) -> str:
        """List exact IDs and saved descriptions for the selected installation.

        Pass installation_id from list_routine_profiles for an installed Agent.
        A signed named-profile context automatically selects its own installation
        and cannot switch to another. Otherwise omission selects default routines.
        Results remain fresh even when request_id is reused.
        """
        return guard.run("list_routines", None, lambda: registry.list_routines(
            installation_id=installation_id, execution_profile=routine_execution_profile(ctx)))

    @server.tool()
    def update_routine_description(routine_id: str, description: str, request_id: str | None = None,
                                   installation_id: str | None = None, ctx: MCPContext = None) -> str:
        """Edit the Hub description in the same installation used by list_routines.

        Use the exact routine_id and installation_id; identical routine IDs can
        exist in different profiles. description is at most 600 characters;
        an empty string clears it. This does not change prompt, schedule,
        enabled state, delivery, or running jobs. Check the saved result.
        """
        execution_profile = routine_execution_profile(ctx)
        target = [installation_id, execution_profile, routine_id]
        return metadata_call("update_routine_description", target, description, request_id,
            lambda: registry.update_routine_description(routine_id=routine_id, description=description,
                installation_id=installation_id, execution_profile=execution_profile))

    @server.tool()
    def retire_agent(slug: str, reason: str = "", request_id: str | None = None) -> str:
        """Archive an Agent so it stops appearing as active in the Hub.

        Args:
            slug: The agent's slug, as passed to register_agent.
            reason: Short note on why it was retired.
            request_id: Optional caller-supplied idempotency key.
        """
        return guard.run("retire_agent", request_id, lambda: registry.retire(slug=slug, reason=reason))

    @server.tool()
    def browser_request_session(
        domain: str,
        action: str = "browse",
        action_level: int = 3,
        agent_slug: str | None = None,
        installation_id: str | None = None,
        browser_profile_id: str | None = None,
        request_shared_live_view: bool = False,
        use_own_chrome: bool = False,
        request_id: str | None = None,
        ctx: MCPContext = None,
    ) -> str:
        """Open a browser session for this runtime.

        By default the session runs in the zero-install isolated browser
        (Steel) with full capability and starts immediately. Set
        use_own_chrome=true only when the owner explicitly asks to use their
        own Chrome (they must have the local runner installed).

        Args:
            domain: The site to browse, e.g. "notion.so" or
                "https://www.notion.so/...".
            action: What the session is for, e.g. "download the monthly report".
            action_level: 3 (default) full capability; 2 writes; 1 navigate;
                0 read only. All start immediately.
            agent_slug / installation_id: Optional assertions about the current
                Agent. Normally omit both: the authenticated execution profile
                selects its installation. These fields cannot switch Agents.
            browser_profile_id: Optional isolated identity profile to reuse
                saved login state (must belong to the owner).
            request_shared_live_view: Request additional sharing allowed by policy.
                Leave false for the owner's ordinary live preview; that preview
                is available without enabling additional sharing.
            use_own_chrome: False (default) uses the isolated Steel browser;
                true drives the owner's real Chrome (requires the local runner).
            request_id: Optional caller-supplied idempotency key.

        Returns: JSON with session_id and status ("queued").
        """
        return browser_call(
            "browser_request_session",
            request_id,
            lambda: browser.request_session(
                domain=domain,
                action=action,
                action_level=action_level,
                agent_slug=agent_slug,
                installation_id=installation_id,
                browser_profile_id=browser_profile_id,
                request_shared_live_view=request_shared_live_view,
                use_own_chrome=use_own_chrome,
            ),
            ctx=ctx,
        )

    @server.tool()
    def browser_execute(
        session_id: str,
        action: str,
        args: dict | None = None,
        agent_slug: str | None = None,
        installation_id: str | None = None,
        request_id: str | None = None,
        ctx: MCPContext = None,
    ) -> Any:
        """Drive the running browser session with one structured action.

        Executed by the browser worker against the isolated Chrome instance
        the owner can watch. Use freely: navigate, fill forms, click, submit.
        Verify the outcome after each step and show the owner what happened.

        Args:
            session_id: The session_id returned by browser_request_session.
            action: navigate | click | type | screenshot | extract | observe | select_option | press_key | scroll | wait | upload.
            args: Action arguments:
                navigate: {"url": "https://...", "timeout": 30000}
                click: {"selector": "button#submit", "timeout": 15000}
                type: {"selector": "input#q", "text": "hello"}
                Targeted actions also accept {"ref": "c1", "snapshot_id": "..."}
                    from the latest observe instead of selector.
                screenshot: {} (returns an MCP JPEG image, never a file path)
                observe: {} (visible controls, dialogs, and page identity)
                select_option: {"selector": "select", "value": "two"}
                press_key: {"selector": "body", "key": "Escape"} or {"selector": "input", "key": "Enter"}
                extract: {"selector": "h1"} or {} for the whole page text
                scroll: {"direction": "up|down|top|bottom"}
                wait: {"ms": 1500}
            agent_slug / installation_id: Optional assertions; normally omit.
                The authenticated execution profile selects the Agent.
            request_id: Optional caller-supplied idempotency key.

        Returns: JSON with status ("succeeded" | "failed" | "denied" |
            "pending") and the action result (url/title, text, screenshot
            image, or error_message). On pending, call browser_action_result
            with the returned action_id; do not execute the action again.
        """
        return browser_call(
            "browser_execute",
            request_id,
            lambda: browser.execute(
                session_id=session_id,
                action=action,
                args=args,
                agent_slug=agent_slug,
                installation_id=installation_id,
            ),
            media=True, ctx=ctx,
        )

    @server.tool()
    def browser_pursue(session_id: str, goal: str, max_steps: int = 15,
                       agent_slug: str | None = None, installation_id: str | None = None,
                       request_id: str | None = None, ctx: MCPContext = None) -> Any:
        """Pursue one explicit goal in an authorized level-2 browser session.

        The worker observes, chooses typed actions with Jev and executes up to
        max_steps (1–40). Login, CAPTCHA and confirmation dialogs stop the run.
        DONE is unverified: inspect the returned observation and verify every
        requested value. On pending, poll browser_action_result with the same
        action_id; never enqueue the goal again. If unconfigured or blocked,
        use browser_execute to continue from the latest observation.
        """
        return browser_call("browser_pursue", request_id,
            lambda: browser.pursue(session_id=session_id, goal=goal, max_steps=max_steps,
                                   agent_slug=agent_slug, installation_id=installation_id), ctx=ctx)

    @server.tool()
    def browser_action_result(session_id: str, action_id: str, request_id: str | None = None, ctx: MCPContext = None) -> Any:
        """Read a previously queued action without executing it again.

        Use the SAME session_id and action_id after browser_execute returns
        pending. A completed screenshot is returned as an MCP image plus short
        metadata. Repeating this read is safe; it never enqueues an action.
        """
        return browser_call("browser_action_result", request_id,
            lambda: browser.action_result(session_id=session_id, action_id=action_id), media=True, readonly=True, ctx=ctx)

    @server.tool()
    def browser_status(session_id: str, request_id: str | None = None, ctx: MCPContext = None) -> str:
        """Check a browser session's current status and recent events.

        Use this to see whether a session is running, awaiting approval, or
        finished, and to inspect recent action outcomes.

        Args:
            session_id: The session_id returned by browser_request_session.
            request_id: Optional caller-supplied idempotency key.
        """
        return browser_call("browser_status", request_id, lambda: browser.status(session_id=session_id), readonly=True, ctx=ctx)

    try:
        from starlette.responses import JSONResponse

        @server.custom_route("/healthz", methods=["GET"])
        async def healthz(_request):  # pragma: no cover - liveness probe
            reachable = registry.session.ping()
            return JSONResponse(
                {"ok": reachable, "supabase": reachable},
                status_code=200 if reachable else 503,
            )
    except (ImportError, AttributeError):  # pragma: no cover - older SDKs
        pass

    return server


def create_registry_app(server, runtime_id: str, *, key_provider=None, require_bearer=None, stateless_http=False, json_response=False):
    """Authenticate each HTTP request and attach only verified profile context.

    The signing key is mounted exclusively in the registry sidecar. Runtime
    profiles receive signed, expiring claims, never the key. Legacy nonbrowser
    tools keep their existing bearer policy during rollout.
    """
    from starlette.middleware.base import BaseHTTPMiddleware
    from starlette.responses import JSONResponse

    if key_provider is None:
        key_path = Path(os.environ.get("HERMES_BROWSER_CONTEXT_KEY_FILE", "/run/hermes-browser-context/context.json"))
        key_provider = lambda: load_signing_key(key_path)
    enforce_bearer = len(AGENT_REGISTRY_TOKEN) >= 32 if require_bearer is None else require_bearer

    class ExecutionContextAuth(BaseHTTPMiddleware):
        async def dispatch(self, request, call_next):
            if request.url.path.rstrip("/") == "/healthz":
                return await call_next(request)
            if enforce_bearer and not bearer_authorized(request.headers.get("Authorization")):
                return JSONResponse({"error": "unauthorized"}, status_code=401)
            request.state.browser_profile = None
            token = request.headers.get(CONTEXT_HEADER)
            if token:
                try:
                    request.state.browser_profile = verify_context_token(token, key_provider(), runtime_id)
                except (ValueError, OSError, KeyError, TypeError):
                    return JSONResponse({"error": "invalid_agent_context"}, status_code=401)
            return await call_next(request)

    if server._hub_sdk2:
        app = server.streamable_http_app(host=server._hub_host, streamable_http_path="/mcp", stateless_http=stateless_http, json_response=json_response)
    else:
        server.settings.stateless_http = stateless_http
        server.settings.json_response = json_response
        app = server.streamable_http_app()
    app.add_middleware(ExecutionContextAuth)
    return app


def _serve_authenticated(server, runtime_id) -> None:  # pragma: no cover - process runner
    import uvicorn
    uvicorn.run(create_registry_app(server, runtime_id), host=server._hub_host,
                port=server._hub_port, log_level=server.settings.log_level.lower())


def main() -> None:  # pragma: no cover - process entrypoint
    logging.basicConfig(
        level=os.environ.get("HERMES_AGENT_REGISTRY_LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    registry = AgentRegistry(
        SupabaseSession(),
        required("HERMES_AGENT_REGISTRY_RUNTIME_ID"),
        os.environ.get("HERMES_HUB_BASE_URL", ""),
    )
    server = build_server(
        registry,
        host=os.environ.get("HERMES_AGENT_REGISTRY_HOST", "0.0.0.0"),
        port=int(os.environ.get("HERMES_AGENT_REGISTRY_PORT", "8791")),
    )
    # Profile context validation always runs, regardless of the legacy bearer
    # rollout. Missing execution context fails closed on browser tools.
    _serve_authenticated(server, registry.runtime_id)


if __name__ == "__main__":  # pragma: no cover
    main()
