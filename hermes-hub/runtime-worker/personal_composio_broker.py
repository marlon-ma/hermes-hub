#!/usr/bin/env python3
"""Container-side execution broker for the personal Composio platform.

Trust model (plan review §3b Amendment 2): this process runs in its own
container on the internal docker network `hermes-personal-composio-net` with
NO published ports. Callers are per-runtime `personal-tool-gateway` sidecars —
the agent CLI itself holds no credential of any kind. Each gateway holds one
per-runtime bearer token (minted by the provisioner); this broker maps that
token to (runtime_id, auth user_id) through a read-only registry file of
sha256 token hashes, so the broker never stores a usable caller token at
rest. The Composio project API key lives ONLY in this container's env
(root-owned 0600 env file on the host) and is only ever sent as the
`x-api-key` header to Composio.

Isolation invariants enforced per request (SECURITY PRIME DIRECTIVE):
- The Composio user id is DERIVED from the authenticated runtime's owner
  (`cmp_p_` + base64url(HMAC-SHA256(salt, "personal:v1:" + lower(uuid))) —
  byte-for-byte the derivation in lib/composio/identity.ts). No endpoint
  accepts a user id from the request.
- Every execution names an explicit connected account, which is re-fetched
  from Composio and required to be owned by the caller's derived id AND
  PRIVATE before execution (defense in depth with the Hub client layer).
- Tool policy is deny-by-default from the shared JSON source of truth
  (lib/composio/policy-catalog.json, mounted read-only): unknown tools,
  blocked entries, missing accounts, and non-allowlisted arguments are
  refused with the same semantics as lib/composio/policy.ts. Approval-class
  tools require an approval proposal id minted by the existing gateway
  approval machinery.
- Audit lines (JSONL, one file per UTC day) never contain tool arguments,
  tokens, provider payloads, or the raw auth uuid (only its sha256 digest).

Sibling of connection_broker.py / model_credential_broker.py: same
never-log-bodies rule, stdlib only.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import os
import re
import stat
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

MAX_BODY = 64 * 1024
MIN_TOKEN_LENGTH = 32
MIN_SALT_LENGTH = 32
# Mirror of MAX_PRELOADED_TOOLS in lib/composio/policy.ts.
MAX_PRELOADED_TOOLS = 20
RATE_LIMIT_CAPACITY = 30
RATE_LIMIT_REFILL_PER_SECOND = RATE_LIMIT_CAPACITY / 60.0
UPSTREAM_TIMEOUT_SECONDS = 60.0
# Mirror of COMPOSIO_API_VERSION_PREFIX in lib/composio/transport.ts.
COMPOSIO_API_PREFIX = "/api/v3.1"
DEFAULT_COMPOSIO_BASE_URL = "https://backend.composio.dev"
DECISIONS = frozenset({"read", "draft", "approval", "blocked"})
# Strict RFC 4122 shape, case-insensitive — mirrors lib/composio/identity.ts.
UUID_PATTERN = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
SHA256_HEX_PATTERN = re.compile(r"^[0-9a-f]{64}$")
USER_AGENT = "hawala-hermes-composio-broker/1"
ERROR_MESSAGE_LIMIT = 512


# ---------------------------------------------------------------------------
# Identity derivation — MUST stay byte-identical to lib/composio/identity.ts
# (parity is pinned by a shared test vector in test_personal_composio_broker).
# ---------------------------------------------------------------------------


def derive_personal_composio_user_id(salt: str, auth_user_id: str, version: int = 1) -> str:
    if not isinstance(salt, str) or len(salt) < MIN_SALT_LENGTH:
        raise ValueError(
            f"Composio identity salt must be at least {MIN_SALT_LENGTH} characters"
        )
    if not isinstance(auth_user_id, str) or not UUID_PATTERN.fullmatch(auth_user_id):
        raise ValueError("Composio identity derivation requires a strict auth.users UUID")
    if not isinstance(version, int) or isinstance(version, bool) or version < 1:
        raise ValueError("Composio identity version must be a positive integer")
    message = f"personal:v{version}:{auth_user_id.lower()}"
    digest = hmac.new(salt.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).digest()
    encoded = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return f"cmp_p_{encoded}"


# ---------------------------------------------------------------------------
# Policy catalog — same JSON source of truth as lib/composio/policy-catalog.ts,
# same evaluation semantics as lib/composio/policy.ts.
# ---------------------------------------------------------------------------


def validate_catalog(entries: list[dict[str, Any]]) -> None:
    """Mirror of validateCatalog in lib/composio/policy.ts plus the decision
    domain check TypeScript gets from its type system."""
    seen: set[tuple[str, str, str]] = set()
    active_by_toolkit: dict[str, int] = {}
    for entry in entries:
        if not isinstance(entry, dict):
            raise RuntimeError("Composio policy catalog: entry must be an object")
        toolkit = entry.get("toolkit")
        tool = entry.get("tool")
        version = entry.get("version")
        decision = entry.get("decision")
        max_output = entry.get("maxOutputBytes")
        for name, value in (("toolkit", toolkit), ("tool", tool), ("version", version)):
            if not isinstance(value, str) or not value:
                raise RuntimeError(f"Composio policy catalog: {name} must be a non-empty string")
        if decision not in DECISIONS:
            raise RuntimeError(
                f"Composio policy catalog: {tool}@{version} has invalid decision {decision!r}"
            )
        key = (toolkit, tool, version)
        if key in seen:
            raise RuntimeError(
                f"Composio policy catalog: duplicate entry for {toolkit}/{tool}@{version}"
            )
        seen.add(key)
        if not isinstance(max_output, int) or isinstance(max_output, bool) or max_output <= 0:
            raise RuntimeError(
                f"Composio policy catalog: {tool}@{version} has invalid maxOutputBytes"
            )
        if decision == "approval" and not entry.get("approvalAction"):
            raise RuntimeError(
                f"Composio policy catalog: approval entry {tool}@{version} is missing approvalAction"
            )
        rules = entry.get("argumentRules")
        if rules is not None:
            allow = rules.get("allow") if isinstance(rules, dict) else None
            if not isinstance(allow, list) or not all(
                isinstance(item, str) and item for item in allow
            ):
                raise RuntimeError(
                    f"Composio policy catalog: {tool}@{version} argumentRules.allow is invalid"
                )
        if decision != "blocked":
            active_by_toolkit[toolkit] = active_by_toolkit.get(toolkit, 0) + 1
    # Per-toolkit ceiling (sessions enable toolkits, so the preload cap binds
    # per toolkit; mirror of the 2026-08-25 change in lib/composio/policy.ts).
    for toolkit_slug, active in active_by_toolkit.items():
        if active > MAX_PRELOADED_TOOLS:
            raise RuntimeError(
                f"Composio policy catalog: {active} non-blocked tools for toolkit \"{toolkit_slug}\" exceeds the cap of {MAX_PRELOADED_TOOLS}"
            )


def load_policy_catalog(path: str) -> list[dict[str, Any]]:
    with open(path, encoding="utf-8") as handle:
        payload = json.load(handle)
    if not isinstance(payload, dict) or payload.get("catalogVersion") != 1:
        raise RuntimeError("Composio policy catalog: catalogVersion must be 1")
    entries = payload.get("entries")
    if not isinstance(entries, list) or not entries:
        raise RuntimeError("Composio policy catalog: entries must be a non-empty array")
    validate_catalog(entries)
    return entries


def find_policy_entry(
    catalog: list[dict[str, Any]], toolkit: str, tool: str, version: str
) -> dict[str, Any] | None:
    for entry in catalog:
        if (
            entry.get("toolkit") == toolkit
            and entry.get("tool") == tool
            and entry.get("version") == version
        ):
            return entry
    return None


# Mirror of READ_VERBS in lib/composio/policy.ts. Composio names tools
# <TOOLKIT>_<VERB>_<OBJECT>, so the second token classifies the call. This is an
# allowlist of reads, not a blocklist of writes: an unanticipated verb falls
# through to approval, which costs a tap, where guessing "probably a read"
# would let an unreviewed tool act on the owner's account unwatched.
READ_VERBS = frozenset({
    "GET", "LIST", "FETCH", "SEARCH", "RETRIEVE", "READ", "FIND", "LOOKUP",
    "COUNT", "DESCRIBE", "CHECK", "VIEW", "SHOW", "QUERY", "DOWNLOAD", "EXPORT",
})

GENERATED_MAX_OUTPUT_BYTES = 65536


# Words that carry no signal in a tool search. An agent phrases a request the
# way a person would — "post to linkedin", "read my unread email" — and every
# one of those words would otherwise have to appear verbatim in a tool's slug
# or description for it to match.
_SEARCH_STOPWORDS = frozenset({
    "a", "an", "and", "any", "are", "as", "at", "be", "by", "can", "do", "for",
    "from", "get", "how", "i", "in", "into", "is", "it", "me", "my", "of", "on",
    "or", "please", "the", "then", "to", "up", "with", "you", "your",
})


def search_tokens(query: str) -> list[str]:
    """Meaningful lowercase tokens from a free-text query.

    An all-stopword query yields no tokens, which callers treat as "no filter".
    Keeping the raw words instead looks tolerant but matches on noise: "to" is
    a substring of "repository", so "to my the" would return an arbitrary slice
    of the catalog and read as a considered answer.
    """
    raw = [part for part in re.split(r"[^a-z0-9]+", (query or "").lower()) if part]
    return [part for part in raw if part not in _SEARCH_STOPWORDS]


def tool_haystack(item: dict[str, Any]) -> str:
    """The searchable text of one result row — identical for reviewed and live
    results, so a single ranking pass can compare them fairly."""
    return " ".join(
        str(part)
        for part in (item.get("toolkit"), item.get("tool"), item.get("description"))
        if isinstance(part, str)
    ).lower()


def search_score(tokens: list[str], haystack: str) -> int:
    """How many query tokens appear in the haystack; 0 means no match.

    Substring rather than word-equality: an agent typing "email" should reach
    GMAIL_FETCH_EMAILS, and "linkedin" should reach LINKEDIN_CREATE_*.
    """
    return sum(1 for token in tokens if token in haystack)


def generated_policy_entry(toolkit: str, tool: str, version: str) -> dict[str, Any]:
    """Mirror of generatedPolicyEntry in lib/composio/policy.ts: the policy for
    a tool nobody has reviewed. Reads run; everything else needs approval."""
    parts = tool.split("_")
    verb = parts[1].upper() if len(parts) > 1 else ""
    is_read = verb in READ_VERBS
    entry: dict[str, Any] = {
        "toolkit": toolkit,
        "tool": tool,
        "version": version,
        "decision": "read" if is_read else "approval",
        "maxOutputBytes": GENERATED_MAX_OUTPUT_BYTES,
        "generated": True,
    }
    if not is_read:
        entry["approvalAction"] = f"{toolkit}.{tool.lower()}"
    return entry


def bound_arguments(
    entry: dict[str, Any], args: dict[str, Any]
) -> dict[str, Any] | None:
    """Mirror of boundArguments in lib/composio/policy.ts: refuse (None) on
    any non-allowlisted argument; clamp capped arguments; never strip.

    Generated entries carry no allowlist — nobody has read those schemas — so
    their arguments pass through. That is why a generated write always needs
    approval: the owner sees what the allowlist did not constrain."""
    if entry.get("generated"):
        return dict(args)
    rules = entry.get("argumentRules") or {}
    allow = set(rules.get("allow") or [])
    caps = rules.get("caps") or {}
    bounded: dict[str, Any] = {}
    for name, value in args.items():
        if name not in allow:
            return None
        cap = caps.get(name)
        if cap is not None:
            # JS `typeof value === "number" && Number.isFinite(value)`:
            # bools are not numbers, non-finite floats are refused.
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                return None
            if not math.isfinite(value):
                return None
            bounded[name] = min(cap, max(1, math.floor(value)))
        else:
            bounded[name] = value
    return bounded


def evaluate_tool_policy(
    catalog: list[dict[str, Any]],
    toolkit: str,
    tool: str,
    version: str,
    connected_account_id: Any,
    args: dict[str, Any],
) -> dict[str, Any]:
    """Refusal order identical to evaluateToolPolicy in lib/composio/policy.ts:
    account_required, then unknown_tool, then blocked, then argument_not_allowed."""
    account = connected_account_id.strip() if isinstance(connected_account_id, str) else ""
    if account == "":
        return {"kind": "refused", "reason": "account_required"}
    # The reviewed catalog wins where it has an entry; everything else gets a
    # generated policy so the whole Composio catalog is reachable. Only an
    # explicit `blocked` entry refuses now — absence no longer does.
    entry = find_policy_entry(catalog, toolkit, tool, version)
    if entry is None:
        entry = generated_policy_entry(toolkit, tool, version)
    if entry.get("decision") == "blocked":
        return {"kind": "refused", "reason": "blocked"}
    bounded = bound_arguments(entry, args)
    if bounded is None:
        return {"kind": "refused", "reason": "argument_not_allowed"}
    result = {
        "kind": "allowed",
        "decision": entry["decision"],
        "bounded_args": bounded,
        "max_output_bytes": entry["maxOutputBytes"],
        "connected_account_id": account,
        "entry": entry,
    }
    if entry.get("decision") == "approval":
        result["kind"] = "approval_required"
        result["approval_action"] = entry.get("approvalAction")
    return result


# ---------------------------------------------------------------------------
# Runtime-token registry — root-owned, mounted read-only, reloaded on change.
# ---------------------------------------------------------------------------


def load_registry(path: str) -> dict[str, dict[str, str]]:
    """token_sha256 (lowercase hex) -> {"runtime_id", "user_id"}. Same file
    strictness as load_runtime_targets in hermes_runtime_worker.py."""
    file_stat = os.stat(path)
    if not stat.S_ISREG(file_stat.st_mode):
        raise RuntimeError("Composio runtime registry path must be a regular file")
    if file_stat.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise RuntimeError(
            "Composio runtime registry file must not be accessible by group or others"
        )
    with open(path, encoding="utf-8") as handle:
        payload = json.load(handle)
    runtimes = payload.get("runtimes") if isinstance(payload, dict) else None
    if not isinstance(runtimes, dict) or not runtimes:
        raise RuntimeError("Composio runtime registry must contain at least one runtime")
    registry: dict[str, dict[str, str]] = {}
    for runtime_id, spec in runtimes.items():
        if not isinstance(runtime_id, str) or not UUID_PATTERN.fullmatch(runtime_id):
            raise RuntimeError("Composio runtime registry: runtime ids must be UUIDs")
        token_hash = spec.get("token_sha256") if isinstance(spec, dict) else None
        user_id = spec.get("user_id") if isinstance(spec, dict) else None
        if not isinstance(token_hash, str) or not SHA256_HEX_PATTERN.fullmatch(token_hash):
            raise RuntimeError(
                "Composio runtime registry: token_sha256 must be 64 lowercase hex chars"
            )
        if not isinstance(user_id, str) or not UUID_PATTERN.fullmatch(user_id):
            raise RuntimeError("Composio runtime registry: user_id must be a UUID")
        if token_hash in registry:
            raise RuntimeError("Composio runtime registry: duplicate token hash")
        registry[token_hash] = {"runtime_id": runtime_id, "user_id": user_id}
    return registry


class CachedRegistryLoader:
    """Reloads the registry file when its mtime/size changes (the existing
    connection_broker pattern), so newly provisioned runtimes work without a
    broker restart. Permission strictness is re-checked on every load."""

    def __init__(self, path: str) -> None:
        self._path = path
        self._lock = threading.Lock()
        self._registry: dict[str, dict[str, str]] | None = None
        self._stamp: tuple[int, int] | None = None

    def __call__(self) -> dict[str, dict[str, str]]:
        with self._lock:
            try:
                file_stat = os.stat(self._path)
                stamp: tuple[int, int] | None = (file_stat.st_mtime_ns, file_stat.st_size)
            except OSError:
                stamp = None
            if self._registry is not None and stamp is not None and stamp == self._stamp:
                return self._registry
            self._registry = load_registry(self._path)
            self._stamp = stamp
            return self._registry


# ---------------------------------------------------------------------------
# Kill switches — no-redeploy incident controls (plan Task 14).
#
# HERMES_COMPOSIO_KILL_FILE names a host-editable JSON file (mounted read-only
# into this container). Flipping a switch takes effect on the next request —
# the file is reloaded when its mtime/size changes, same pattern as the
# runtime registry. Semantics:
#   - env var unset, file absent, or file unreadable  -> everything enabled
#   - file present but malformed                      -> FAIL CLOSED (global
#     disable) + one stderr warning per file version
# Enforcement order (before policy evaluation):
#   global -> runtime -> user -> toolkit -> tool -> writes_disabled
# The user dimension is keyed by the auth.users UUID (the registry's user_id),
# never by the derived Composio id — operators know auth uuids, not HMACs.
# ---------------------------------------------------------------------------


KILL_SWITCH_LIST_KEYS = ("toolkits", "tools", "users", "runtimes")
KILL_SWITCH_BOOL_KEYS = ("global_disabled", "writes_disabled")

PERMISSIVE_KILL_SWITCH: dict[str, Any] = {
    "global_disabled": False,
    "writes_disabled": False,
    "toolkits": frozenset(),
    "tools": frozenset(),
    "users": frozenset(),
    "runtimes": frozenset(),
}

FAIL_CLOSED_KILL_SWITCH: dict[str, Any] = dict(
    PERMISSIVE_KILL_SWITCH, global_disabled=True
)


def parse_kill_switch(payload: Any) -> dict[str, Any]:
    """Normalizes the kill-switch JSON. Raises ValueError on any malformed
    shape — the caller fails CLOSED on that. Missing keys default to enabled."""
    if not isinstance(payload, dict):
        raise ValueError("kill switch: top level must be a JSON object")
    known = set(KILL_SWITCH_LIST_KEYS) | set(KILL_SWITCH_BOOL_KEYS)
    unknown = set(payload) - known
    if unknown:
        # A typo like "toolkit" must not silently leave everything enabled.
        raise ValueError(f"kill switch: unknown keys {sorted(unknown)}")
    config: dict[str, Any] = {}
    for key in KILL_SWITCH_BOOL_KEYS:
        value = payload.get(key, False)
        if not isinstance(value, bool):
            raise ValueError(f"kill switch: {key} must be a boolean")
        config[key] = value
    for key in KILL_SWITCH_LIST_KEYS:
        value = payload.get(key, [])
        if not isinstance(value, list) or not all(
            isinstance(item, str) and item for item in value
        ):
            raise ValueError(f"kill switch: {key} must be a list of strings")
        if key in ("users", "runtimes"):
            for item in value:
                if not UUID_PATTERN.fullmatch(item):
                    raise ValueError(
                        f"kill switch: {key} entries must be UUIDs "
                        "(users = auth.users ids, never derived cmp_p_ ids)"
                    )
            config[key] = frozenset(item.lower() for item in value)
        else:
            config[key] = frozenset(value)
    return config


class CachedKillSwitchLoader:
    """Same mtime/size cache as CachedRegistryLoader, but with incident
    semantics: this loader NEVER raises — it returns a permissive config for
    an absent/unreadable file and a fail-closed config (with one stderr
    warning per file version) for a malformed one."""

    def __init__(self, path: str) -> None:
        self._path = path
        self._lock = threading.Lock()
        self._config: dict[str, Any] = PERMISSIVE_KILL_SWITCH
        self._stamp: tuple[int, int] | None = None

    def __call__(self) -> dict[str, Any]:
        with self._lock:
            try:
                file_stat = os.stat(self._path)
            except OSError:
                # Absent file: everything enabled, cache nothing so the file
                # takes effect the moment it appears.
                self._stamp = None
                self._config = PERMISSIVE_KILL_SWITCH
                return self._config
            stamp = (file_stat.st_mtime_ns, file_stat.st_size)
            if stamp == self._stamp:
                return self._config
            try:
                with open(self._path, encoding="utf-8") as handle:
                    payload = json.load(handle)
                config = parse_kill_switch(payload)
            except OSError:
                # Exists but unreadable (e.g. a directory left by a docker
                # bind mount before the file was created): enabled per spec.
                self._stamp = None
                self._config = PERMISSIVE_KILL_SWITCH
                return self._config
            except (ValueError, UnicodeDecodeError) as error:
                # Malformed file = an operator TRIED to flip a switch and
                # got the JSON wrong. Fail closed, never open.
                print(
                    "personal_composio_broker: kill-switch file "
                    f"{self._path} is malformed ({error}); failing CLOSED "
                    "(global disable) until it parses",
                    file=sys.stderr,
                    flush=True,
                )
                self._stamp = stamp
                self._config = FAIL_CLOSED_KILL_SWITCH
                return self._config
            self._stamp = stamp
            self._config = config
            return self._config


def evaluate_kill_switch(
    config: dict[str, Any],
    *,
    runtime_id: str,
    user_id: str,
    toolkit: str | None = None,
    tool: str | None = None,
    is_write: bool = False,
) -> str | None:
    """Returns the first tripped dimension name, or None when allowed.
    Order is fixed: global -> runtime -> user -> toolkit -> tool -> writes."""
    if config["global_disabled"]:
        return "global"
    if runtime_id.lower() in config["runtimes"]:
        return "runtime"
    if user_id.lower() in config["users"]:
        return "user"
    if toolkit is not None and toolkit in config["toolkits"]:
        return "toolkit"
    if toolkit is not None and tool is not None and f"{toolkit}/{tool}" in config["tools"]:
        return "tool"
    if is_write and config["writes_disabled"]:
        return "writes"
    return None


# ---------------------------------------------------------------------------
# Rate limiting — per-runtime token bucket, 30 requests/minute.
# ---------------------------------------------------------------------------


class TokenBucket:
    def __init__(
        self,
        capacity: int = RATE_LIMIT_CAPACITY,
        refill_per_second: float = RATE_LIMIT_REFILL_PER_SECOND,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._capacity = float(capacity)
        self._refill = refill_per_second
        self._clock = clock
        self._lock = threading.Lock()
        self._buckets: dict[str, tuple[float, float]] = {}

    def allow(self, key: str) -> bool:
        now = self._clock()
        with self._lock:
            tokens, last = self._buckets.get(key, (self._capacity, now))
            tokens = min(self._capacity, tokens + (now - last) * self._refill)
            if tokens >= 1.0:
                self._buckets[key] = (tokens - 1.0, now)
                return True
            self._buckets[key] = (tokens, now)
            return False


# ---------------------------------------------------------------------------
# Composio upstream transport — stdlib urllib, injectable for tests.
# ---------------------------------------------------------------------------


class UpstreamTimeoutError(Exception):
    """Composio did not answer within the upstream deadline."""


class UpstreamUnreachableError(Exception):
    """Network-level failure before an HTTP status was received."""


def build_default_transport(
    api_key: str, base_url: str
) -> Callable[[str, str, dict[str, str] | None, dict[str, Any] | None], tuple[int, Any]]:
    """Returns transport(method, path, query, body) -> (status, parsed_json).

    Error-response bodies are deliberately never read or parsed — upstream
    auth failures must not leak Composio's error payload to callers or logs.
    """
    origin = base_url.rstrip("/")

    def transport(
        method: str,
        path: str,
        query: dict[str, str] | None = None,
        body: dict[str, Any] | None = None,
    ) -> tuple[int, Any]:
        url = f"{origin}{COMPOSIO_API_PREFIX}{path}"
        if query:
            url = f"{url}?{urllib.parse.urlencode(query)}"
        data = None
        headers = {"x-api-key": api_key, "User-Agent": USER_AGENT}
        if body is not None:
            data = json.dumps(body, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
                raw = response.read()
                try:
                    return response.status, json.loads(raw) if raw else None
                except ValueError:
                    return response.status, None
        except urllib.error.HTTPError as error:
            # Never read the error body: it must not reach callers or logs.
            return error.code, None
        except TimeoutError as error:
            raise UpstreamTimeoutError(path) from error
        except urllib.error.URLError as error:
            if isinstance(getattr(error, "reason", None), TimeoutError):
                raise UpstreamTimeoutError(path) from error
            raise UpstreamUnreachableError(path) from error
        except OSError as error:
            raise UpstreamUnreachableError(path) from error

    return transport


def upstream_error_response(status: int) -> tuple[int, dict[str, str]]:
    """Maps a non-2xx Composio status to the broker's caller-facing error.
    Upstream bodies are never forwarded."""
    if status in (401, 403):
        return 502, {"error": "upstream_auth_failed"}
    if status == 429:
        return 429, {"error": "upstream_rate_limited"}
    return 502, {"error": "upstream_error"}


# ---------------------------------------------------------------------------
# Connected-account parsing — mirrors parseConnectedAccount in client.ts.
# ---------------------------------------------------------------------------


def _read_str(payload: dict[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = payload.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def parse_connected_account(payload: Any) -> dict[str, Any] | None:
    # Verified 2026-08-26 against the live v3 API: rows are snake_case with
    # the toolkit slug ONLY nested as toolkit.slug, the user label as `alias`,
    # and the ACL shape as experimental.account_type ("PRIVATE" | "SHARED").
    # Fail closed: any present-but-non-PRIVATE account_type counts as shared;
    # the legacy is_shared / sharing / visibility spellings stay as
    # belt-and-braces.
    if not isinstance(payload, dict):
        return None
    account_id = _read_str(payload, "id", "nanoid", "connected_account_id")
    if account_id is None:
        return None
    toolkit_slug = _read_str(payload, "toolkit_slug", "toolkitSlug")
    if toolkit_slug is None and isinstance(payload.get("toolkit"), dict):
        toolkit_slug = _read_str(payload["toolkit"], "slug")
    experimental = payload.get("experimental")
    account_type = (
        _read_str(experimental, "account_type")
        if isinstance(experimental, dict)
        else None
    )
    sharing = (_read_str(payload, "sharing", "visibility") or "").upper()
    shared = (
        (account_type is not None and account_type.upper() != "PRIVATE")
        or payload.get("is_shared") is True
        or payload.get("isShared") is True
        or sharing == "SHARED"
    )
    return {
        "id": account_id,
        "user_id": _read_str(payload, "user_id", "userId"),
        "toolkit": toolkit_slug,
        "status": _read_str(payload, "status"),
        "label": _read_str(payload, "alias", "label", "name"),
        "shared": shared,
    }


# ---------------------------------------------------------------------------
# Audit — JSONL, one file per UTC day. NEVER arguments/tokens/payloads.
# ---------------------------------------------------------------------------


class AuditLog:
    def __init__(self, directory: str) -> None:
        self._directory = directory
        self._lock = threading.Lock()

    def record(self, record: dict[str, Any]) -> None:
        os.makedirs(self._directory, mode=0o700, exist_ok=True)
        day = datetime.now(timezone.utc).strftime("%Y%m%d")
        path = os.path.join(self._directory, f"audit-{day}.jsonl")
        line = json.dumps(record, separators=(",", ":"), sort_keys=True)
        with self._lock:
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(descriptor, "a", encoding="utf-8") as handle:
                handle.write(line + "\n")


def user_id_digest(auth_user_id: str) -> str:
    """sha256 of the (lowercased) auth uuid — audit lines never carry the raw uuid."""
    return hashlib.sha256(auth_user_id.lower().encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Broker state + HTTP surface.
# ---------------------------------------------------------------------------


class BrokerState:
    def __init__(
        self,
        *,
        salt: str,
        catalog: list[dict[str, Any]],
        registry_loader: Callable[[], dict[str, dict[str, str]]],
        audit: AuditLog,
        transport: Callable[..., tuple[int, Any]],
        clock: Callable[[], float] = time.monotonic,
        rate_limiter: TokenBucket | None = None,
        kill_switch_loader: Callable[[], dict[str, Any]] | None = None,
    ) -> None:
        if len(salt) < MIN_SALT_LENGTH:
            raise RuntimeError(
                f"COMPOSIO_PERSONAL_ID_SALT must contain at least {MIN_SALT_LENGTH} characters"
            )
        self.salt = salt
        self.catalog = catalog
        self.registry_loader = registry_loader
        self.audit = audit
        self.transport = transport
        self.clock = clock
        self.rate_limiter = rate_limiter or TokenBucket(clock=clock)
        self.kill_switch_loader = kill_switch_loader or (
            lambda: PERMISSIVE_KILL_SWITCH
        )
        self._schema_cache: dict[tuple[str, str, str], Any] = {}
        self._schema_lock = threading.Lock()

    def derive_user_id(self, auth_user_id: str) -> str:
        return derive_personal_composio_user_id(self.salt, auth_user_id)

    def schema_cache_get(self, key: tuple[str, str, str]) -> Any | None:
        with self._schema_lock:
            return self._schema_cache.get(key)

    def schema_cache_put(self, key: tuple[str, str, str], schema: Any) -> None:
        with self._schema_lock:
            self._schema_cache[key] = schema


class Handler(BaseHTTPRequestHandler):
    server_version = "HermesComposioBroker/1"

    def log_message(self, _format: str, *_args: Any) -> None:
        # Requests name tools and accounts; responses carry provider data.
        # Never log either — the audit trail is the only record, by design.
        return

    @property
    def state(self) -> BrokerState:
        return self.server.broker_state  # type: ignore[attr-defined]

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            self.send_json(200, {"ok": True})
        else:
            self.send_json(404, {"error": "not_found"})

    def authenticate(self) -> dict[str, str] | None:
        """Bearer token -> {"runtime_id", "user_id"} or None. Constant-time
        compare of the token's sha256 against every registry hash; the scan
        never short-circuits on a match."""
        supplied = self.headers.get("Authorization", "")
        if not supplied.startswith("Bearer "):
            return None
        token = supplied[len("Bearer "):]
        if len(token) < MIN_TOKEN_LENGTH:
            return None
        digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
        registry = self.state.registry_loader()
        found: dict[str, str] | None = None
        for token_hash, identity in registry.items():
            if hmac.compare_digest(digest, token_hash):
                found = identity
        return found

    def read_body(self) -> dict[str, Any] | None:
        """Parsed JSON object, or None after an error response was sent."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_json(400, {"error": "invalid_request"})
            return None
        if length > MAX_BODY:
            # Drain a bounded amount so a well-behaved client can finish its
            # write before the refusal lands; never an unbounded read.
            self.rfile.read(min(length, MAX_BODY * 4))
            self.send_json(413, {"error": "request_too_large"})
            return None
        if length < 0:
            self.send_json(400, {"error": "invalid_request"})
            return None
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw or b"{}")
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_json(400, {"error": "invalid_json"})
            return None
        if not isinstance(payload, dict):
            self.send_json(400, {"error": "invalid_request"})
            return None
        return payload

    def do_POST(self) -> None:  # noqa: N802
        routes = {
            "/v1/search": self.handle_search,
            "/v1/schema": self.handle_schema,
            "/v1/accounts": self.handle_accounts,
            "/v1/execute": self.handle_execute,
        }
        handler = routes.get(self.path)
        if handler is None:
            self.send_json(404, {"error": "not_found"})
            return
        try:
            caller = self.authenticate()
        except Exception:
            self.send_json(503, {"error": "registry_unavailable"})
            return
        if caller is None:
            self.send_json(401, {"error": "unauthorized"})
            return
        if not self.state.rate_limiter.allow(caller["runtime_id"]):
            self.send_json(429, {"error": "rate_limited"})
            return
        if self.path != "/v1/execute":
            # Caller-level kill switches gate every endpoint. The execute
            # path runs the FULL check (incl. toolkit/tool/writes) inside
            # handle_execute so the refusal lands in the audit trail.
            tripped = evaluate_kill_switch(
                self.state.kill_switch_loader(),
                runtime_id=caller["runtime_id"],
                user_id=caller["user_id"],
            )
            if tripped is not None:
                self.send_json(503, {"error": "kill_switch"})
                return
        body = self.read_body()
        if body is None:
            return
        handler(caller, body)

    # ---- endpoints --------------------------------------------------------

    def handle_search(self, caller: dict[str, str], body: dict[str, Any]) -> None:
        query = body.get("query")
        toolkit = body.get("toolkit")
        if query is not None and not isinstance(query, str):
            self.send_json(400, {"error": "invalid_request"})
            return
        if toolkit is not None and not isinstance(toolkit, str):
            self.send_json(400, {"error": "invalid_request"})
            return
        tokens = search_tokens(query or "")
        ranked: list[dict[str, Any]] = []
        for entry in self.state.catalog:
            if entry.get("decision") == "blocked":
                continue
            if toolkit and entry.get("toolkit") != toolkit:
                continue
            description = entry.get("description")
            haystack = " ".join(
                part
                for part in (entry.get("toolkit"), entry.get("tool"), description)
                if isinstance(part, str)
            ).lower()
            score = search_score(tokens, haystack) if tokens else 1
            if score == 0:
                continue
            item: dict[str, Any] = {
                "toolkit": entry["toolkit"],
                "tool": entry["tool"],
                "version": entry["version"],
                "decision": entry["decision"],
            }
            if isinstance(description, str):
                item["description"] = description
            ranked.append(item)
        tools = ranked

        # The reviewed catalog covers a handful of toolkits; the rest are
        # reachable through the generated policy but have nothing local to
        # list, so an agent could execute them yet never find them.
        #
        # Naming a toolkit asks Composio directly. Not naming one used to end
        # here with an empty list, which is how a connected LinkedIn looked
        # exactly like no LinkedIn at all: the agent searches "post to
        # linkedin", gets nothing back, and reports the app is not connected.
        # The agent does not know Composio's slugs, so requiring one was
        # requiring knowledge only this search could have supplied.
        #
        # With no toolkit named, fall back to the toolkits this caller has
        # actually connected — a small set, and precisely the ones worth
        # offering, since those are the only ones it can act on.
        if toolkit:
            if not tools:
                tools.extend(self._live_toolkit_tools(toolkit, tokens))
        else:
            covered = {entry.get("toolkit") for entry in tools}
            for slug in self._connected_toolkits(caller):
                if slug in covered:
                    continue
                tools.extend(self._live_toolkit_tools(slug, tokens))

        # Rank the WHOLE set at once. Ranking each source separately meant a
        # live result could never outrank a reviewed one no matter how much
        # better it matched: "post to linkedin" led with SLACK_CHAT_POST_MESSAGE
        # (one token) because the LinkedIn tools (two tokens) were appended
        # after the reviewed block had already been sorted.
        if tokens:
            tools = [
                item
                for _score, _index, item in sorted(
                    (
                        (-search_score(tokens, tool_haystack(item)), index, item)
                        for index, item in enumerate(tools)
                    ),
                    key=lambda row: (row[0], row[1]),
                )
            ]

        self.send_json(200, {"tools": tools})

    # A caller's connected toolkits is the natural scope for an unscoped
    # search, and it is bounded by how many apps one person connects.
    MAX_SEARCHED_TOOLKITS = 8

    def _connected_toolkits(self, caller: dict[str, str]) -> list[str]:
        """Slugs this caller has an ACTIVE connection to. Best effort: an
        upstream failure yields nothing rather than failing the search."""
        try:
            derived = self.state.derive_user_id(caller["user_id"])
            status, payload = self.state.transport(
                "GET", "/connected_accounts", {"user_ids": derived}
            )
        except (UpstreamTimeoutError, UpstreamUnreachableError, KeyError):
            return []
        if status != 200:
            return []
        if isinstance(payload, dict):
            rows = payload.get("items")
            if not isinstance(rows, list):
                rows = payload.get("data") if isinstance(payload.get("data"), list) else []
        elif isinstance(payload, list):
            rows = payload
        else:
            rows = []
        slugs: list[str] = []
        for row in rows:
            account = parse_connected_account(row)
            # Same scoping rule as handle_accounts: a foreign or shared row is
            # dropped, never searched on this caller's behalf.
            if account is None or account["user_id"] != derived or account["shared"]:
                continue
            if str(account["status"]).upper() != "ACTIVE":
                continue
            slug = account["toolkit"]
            if isinstance(slug, str) and slug and slug not in slugs:
                slugs.append(slug)
        return slugs[: self.MAX_SEARCHED_TOOLKITS]

    def _live_toolkit_tools(
        self, toolkit: str, tokens: list[str]
    ) -> list[dict[str, Any]]:
        """Composio's tools for one toolkit, decisions from the generated
        policy. Best effort: an upstream failure yields nothing rather than
        failing the search, because the reviewed results are already sent."""
        try:
            status, payload = self.state.transport(
                "GET",
                f"/tools?toolkit_slug={urllib.parse.quote(toolkit, safe='')}&limit=100",
            )
        except (UpstreamTimeoutError, UpstreamUnreachableError):
            return []
        if status != 200 or not isinstance(payload, dict):
            return []
        items = payload.get("items")
        if not isinstance(items, list):
            return []
        scored: list[dict[str, Any]] = []
        out: list[dict[str, Any]] = []
        for row in items:
            if not isinstance(row, dict):
                continue
            slug = row.get("slug") or row.get("name")
            if not isinstance(slug, str) or not slug:
                continue
            version = row.get("version")
            version = version if isinstance(version, str) and version else "latest"
            description = row.get("description")
            haystack = f"{toolkit} {slug} {description or ''}".lower()
            score = search_score(tokens, haystack) if tokens else 1
            if score == 0:
                continue
            entry = generated_policy_entry(toolkit, slug, version)
            item: dict[str, Any] = {
                "toolkit": toolkit,
                "tool": slug,
                "version": version,
                "decision": entry["decision"],
            }
            if isinstance(description, str):
                item["description"] = description
            scored.append(item)
        return scored

    def handle_schema(self, _caller: dict[str, str], body: dict[str, Any]) -> None:
        toolkit = body.get("toolkit")
        tool = body.get("tool")
        version = body.get("version")
        if not all(isinstance(v, str) and v for v in (toolkit, tool, version)):
            self.send_json(400, {"error": "invalid_request"})
            return
        entry = find_policy_entry(self.state.catalog, toolkit, tool, version)
        if entry is None:
            # Uncatalogued tools are executable under the generated policy, so
            # their schema has to be readable too — otherwise the documented
            # search -> schema -> execute workflow dead-ends before execute.
            entry = generated_policy_entry(toolkit, tool, version)
        if entry.get("decision") == "blocked":
            self.send_json(403, {"error": "policy_refused"})
            return
        key = (toolkit, tool, version)
        cached = self.state.schema_cache_get(key)
        if cached is not None:
            self.send_json(200, {"schema": cached})
            return
        try:
            status, payload = self.state.transport(
                "GET", f"/tools/{urllib.parse.quote(tool, safe='')}"
            )
        except UpstreamTimeoutError:
            self.send_json(504, {"error": "upstream_timeout"})
            return
        except UpstreamUnreachableError:
            self.send_json(502, {"error": "upstream_unreachable"})
            return
        if status != 200 or not isinstance(payload, dict):
            error_status, error_payload = upstream_error_response(status)
            self.send_json(error_status, error_payload)
            return
        # Tool schemas are public catalog data — safe to cache per version pin.
        self.state.schema_cache_put(key, payload)
        self.send_json(200, {"schema": payload})

    def handle_accounts(self, caller: dict[str, str], body: dict[str, Any]) -> None:
        toolkit = body.get("toolkit")
        if toolkit is not None and not isinstance(toolkit, str):
            self.send_json(400, {"error": "invalid_request"})
            return
        derived = self.state.derive_user_id(caller["user_id"])
        query = {"user_ids": derived}
        if toolkit:
            query["toolkit_slugs"] = toolkit
        try:
            status, payload = self.state.transport("GET", "/connected_accounts", query)
        except UpstreamTimeoutError:
            self.send_json(504, {"error": "upstream_timeout"})
            return
        except UpstreamUnreachableError:
            self.send_json(502, {"error": "upstream_unreachable"})
            return
        if status != 200:
            error_status, error_payload = upstream_error_response(status)
            self.send_json(error_status, error_payload)
            return
        if isinstance(payload, dict):
            rows = payload.get("items")
            if not isinstance(rows, list):
                rows = payload.get("data") if isinstance(payload.get("data"), list) else []
        elif isinstance(payload, list):
            rows = payload
        else:
            rows = []
        accounts = []
        for row in rows:
            account = parse_connected_account(row)
            # Defense in depth: the query is already scoped to the derived id,
            # but a foreign or shared row is silently dropped, never returned.
            if account is None or account["user_id"] != derived or account["shared"]:
                continue
            item: dict[str, Any] = {
                "connected_account_id": account["id"],
                "toolkit": account["toolkit"],
                "status": account["status"],
            }
            if account["label"]:
                item["label"] = account["label"]
            accounts.append(item)
        self.send_json(200, {"accounts": accounts})

    def handle_execute(self, caller: dict[str, str], body: dict[str, Any]) -> None:
        toolkit = body.get("toolkit")
        tool = body.get("tool")
        version = body.get("version")
        arguments = body.get("arguments", {})
        if not all(isinstance(v, str) and v for v in (toolkit, tool, version)):
            self.send_json(400, {"error": "invalid_request"})
            return
        if not isinstance(arguments, dict):
            self.send_json(400, {"error": "invalid_request"})
            return

        started = self.state.clock()
        audit_base: dict[str, Any] = {
            "runtime_id": caller["runtime_id"],
            "user_id_digest": user_id_digest(caller["user_id"]),
            "toolkit": toolkit,
            "tool": tool,
            "version": version,
            "connected_account_id": body.get("connected_account_id")
            if isinstance(body.get("connected_account_id"), str)
            else None,
        }

        def finish(
            status: int,
            payload: dict[str, Any],
            *,
            decision: str,
            outcome: str,
            response_bytes: int = 0,
            approval_proposal_id: str | None = None,
        ) -> None:
            record = dict(audit_base)
            record["ts"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            record["decision"] = decision
            record["outcome"] = outcome
            record["response_bytes"] = response_bytes
            record["latency_ms"] = int((self.state.clock() - started) * 1000)
            if approval_proposal_id is not None:
                record["approval_proposal_id"] = approval_proposal_id
            self.state.audit.record(record)
            self.send_json(status, payload)

        # Kill switches run BEFORE policy evaluation (incident controls beat
        # everything except authentication and rate limiting). Resolve the
        # same reviewed-or-generated policy used below: uncatalogued tools
        # and new versions can execute too. Draft creation also writes to an
        # external account, so the write freeze must cover that class.
        entry = find_policy_entry(self.state.catalog, toolkit, tool, version)
        if entry is None:
            entry = generated_policy_entry(toolkit, tool, version)
        tripped = evaluate_kill_switch(
            self.state.kill_switch_loader(),
            runtime_id=caller["runtime_id"],
            user_id=caller["user_id"],
            toolkit=toolkit,
            tool=tool,
            is_write=entry.get("decision") in {"approval", "draft"},
        )
        if tripped is not None:
            audit_base["kill_switch"] = tripped
            finish(
                503,
                {"error": "kill_switch"},
                decision="kill_switch",
                outcome="refused",
            )
            return

        evaluation = evaluate_tool_policy(
            self.state.catalog,
            toolkit,
            tool,
            version,
            body.get("connected_account_id"),
            arguments,
        )
        if evaluation["kind"] == "refused":
            reason = evaluation["reason"]
            finish(403, {"error": reason}, decision=reason, outcome="refused")
            return

        decision = evaluation["decision"]
        approval_proposal_id: str | None = None
        if evaluation["kind"] == "approval_required":
            supplied = body.get("approval_proposal_id")
            if supplied is None:
                finish(
                    403,
                    {"error": "approval_required"},
                    decision=decision,
                    outcome="refused",
                )
                return
            if not isinstance(supplied, str) or not UUID_PATTERN.fullmatch(supplied):
                finish(
                    400,
                    {"error": "invalid_approval_proposal"},
                    decision=decision,
                    outcome="refused",
                )
                return
            approval_proposal_id = supplied

        account_id = evaluation["connected_account_id"]
        audit_base["connected_account_id"] = account_id
        derived = self.state.derive_user_id(caller["user_id"])

        def upstream_failure(status: int) -> None:
            error_status, error_payload = upstream_error_response(status)
            finish(
                error_status,
                error_payload,
                decision=decision,
                outcome="error",
                approval_proposal_id=approval_proposal_id,
            )

        # Ownership: re-fetch the account and require caller ownership AND
        # PRIVATE before executing (SECURITY PRIME DIRECTIVE — this holds
        # even if a gateway is compromised and names a foreign account id).
        try:
            status, payload = self.state.transport(
                "GET", f"/connected_accounts/{urllib.parse.quote(account_id, safe='')}"
            )
        except UpstreamTimeoutError:
            finish(
                504,
                {"error": "upstream_timeout"},
                decision=decision,
                outcome="timeout",
                approval_proposal_id=approval_proposal_id,
            )
            return
        except UpstreamUnreachableError:
            finish(
                502,
                {"error": "upstream_unreachable"},
                decision=decision,
                outcome="uncertain",
                approval_proposal_id=approval_proposal_id,
            )
            return
        if status == 404:
            # No existence oracle: an unknown account answers exactly like a
            # foreign one.
            finish(
                403,
                {"error": "account_ownership_mismatch"},
                decision=decision,
                outcome="refused",
                approval_proposal_id=approval_proposal_id,
            )
            return
        if status != 200:
            upstream_failure(status)
            return
        account = parse_connected_account(payload)
        if account is None or account["user_id"] != derived or account["shared"]:
            finish(
                403,
                {"error": "account_ownership_mismatch"},
                decision=decision,
                outcome="refused",
                approval_proposal_id=approval_proposal_id,
            )
            return

        try:
            status, payload = self.state.transport(
                "POST",
                f"/tools/execute/{urllib.parse.quote(tool, safe='')}",
                None,
                {
                    "user_id": derived,
                    "connected_account_id": account_id,
                    "arguments": evaluation["bounded_args"],
                    "version": version,
                },
            )
        except UpstreamTimeoutError:
            finish(
                504,
                {"error": "upstream_timeout"},
                decision=decision,
                outcome="timeout",
                approval_proposal_id=approval_proposal_id,
            )
            return
        except UpstreamUnreachableError:
            # The execution may or may not have happened upstream.
            finish(
                502,
                {"error": "upstream_unreachable"},
                decision=decision,
                outcome="uncertain",
                approval_proposal_id=approval_proposal_id,
            )
            return
        if status != 200 or not isinstance(payload, dict):
            upstream_failure(status)
            return

        successful = payload.get("successful") is True
        data = payload.get("data")
        error = payload.get("error")
        if isinstance(error, str) and len(error) > ERROR_MESSAGE_LIMIT:
            error = error[:ERROR_MESSAGE_LIMIT]
        elif not isinstance(error, str):
            error = None

        max_output = evaluation["max_output_bytes"]
        serialized = json.dumps(data, separators=(",", ":"))
        response_bytes = len(serialized.encode("utf-8"))
        if response_bytes > max_output:
            # Slice on encoded BYTES, not str characters: a character-index
            # slice of multibyte JSON (CJK/emoji) would let up to ~4x the byte
            # ceiling through. errors="ignore" drops a partial trailing rune.
            data_prefix = serialized.encode("utf-8")[:max_output].decode(
                "utf-8", errors="ignore"
            )
            data = {
                "truncated": True,
                "total_bytes": response_bytes,
                "data_prefix": data_prefix,
            }
        finish(
            200,
            {"successful": successful, "data": data, "error": error},
            decision=decision,
            outcome="ok" if successful else "error",
            response_bytes=response_bytes,
            approval_proposal_id=approval_proposal_id,
        )


class BrokerHTTPServer(ThreadingHTTPServer):
    # Request threads must never block interpreter shutdown.
    daemon_threads = True


def create_server(state: BrokerState, host: str = "0.0.0.0", port: int = 8793) -> ThreadingHTTPServer:
    server = BrokerHTTPServer((host, port), Handler)
    server.broker_state = state  # type: ignore[attr-defined]
    return server


def main() -> None:
    api_key = os.environ.get("COMPOSIO_PERSONAL_API_KEY", "")
    salt = os.environ.get("COMPOSIO_PERSONAL_ID_SALT", "")
    base_url = os.environ.get("COMPOSIO_BASE_URL", DEFAULT_COMPOSIO_BASE_URL)
    policy_file = os.environ.get("HERMES_COMPOSIO_POLICY_FILE", "")
    registry_file = os.environ.get("HERMES_COMPOSIO_REGISTRY_FILE", "")
    audit_dir = os.environ.get("HERMES_COMPOSIO_AUDIT_DIR", "")
    if not api_key:
        raise RuntimeError("COMPOSIO_PERSONAL_API_KEY is required")
    if len(salt) < MIN_SALT_LENGTH:
        raise RuntimeError(
            f"COMPOSIO_PERSONAL_ID_SALT must contain at least {MIN_SALT_LENGTH} characters"
        )
    if not policy_file or not registry_file or not audit_dir:
        raise RuntimeError(
            "HERMES_COMPOSIO_POLICY_FILE, HERMES_COMPOSIO_REGISTRY_FILE, and "
            "HERMES_COMPOSIO_AUDIT_DIR are required"
        )
    catalog = load_policy_catalog(policy_file)
    registry_loader = CachedRegistryLoader(registry_file)
    registry_loader()  # Fail fast at startup on missing/lax-permission registry.
    kill_file = os.environ.get("HERMES_COMPOSIO_KILL_FILE", "").strip()
    kill_switch_loader: Callable[[], dict[str, Any]] | None = (
        CachedKillSwitchLoader(kill_file) if kill_file else None
    )
    state = BrokerState(
        salt=salt,
        catalog=catalog,
        registry_loader=registry_loader,
        audit=AuditLog(audit_dir),
        transport=build_default_transport(api_key, base_url),
        kill_switch_loader=kill_switch_loader,
    )
    port = int(os.environ.get("HERMES_COMPOSIO_BROKER_PORT", "8793"))
    create_server(state, port=port).serve_forever()


if __name__ == "__main__":
    main()
