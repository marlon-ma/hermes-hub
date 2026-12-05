#!/usr/bin/env python3
"""Approval-enforcing tool gateway for one Personal runtime.

This sidecar is the only thing the agent container can call to reach an outside
app. It executes nothing itself: it authenticates the caller, applies the
one-tap approval contract to write-class tool calls, and forwards to the
composio-broker container using a bearer token the agent never holds.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import pathlib
import re
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone

from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


HERMES_HOME = pathlib.Path(os.environ.get("HERMES_HOME", "/opt/data"))
MAX_BODY_BYTES = 64 * 1024
# Ceiling on a broker response we will read into memory.
MAX_OUTPUT_BYTES = 1024 * 1024

# Per-runtime bearer for this sidecar. Isolation used to be Docker-network only:
# the server bound 0.0.0.0:8788 and validated request shape but nothing else, so
# anything that reached the personal-runtime network could drive the user's apps.
# The token is minted per runtime by provision-employee-runtimes.py and injected
# into both this sidecar's env and the agent's env; the agent-side CLI
# (personal_composio_cli) sends it as `Authorization: Bearer <token>`. Mirrors
# connection_broker.py: >=32 chars, hmac.compare_digest, fail closed if unset.
TOOL_GATEWAY_TOKEN = os.environ.get("HERMES_TOOL_GATEWAY_TOKEN", "")


def bearer_authorized(authorization: str | None) -> bool:
    """True only when a well-configured token matches the supplied header."""
    token = TOOL_GATEWAY_TOKEN
    if not token or len(token) < 32:
        return False
    return hmac.compare_digest(authorization or "", f"Bearer {token}")


class GatewayError(RuntimeError):
    def __init__(self, code: str, message: str, status: int = HTTPStatus.BAD_REQUEST, **extra: Any):
        super().__init__(message)
        self.code = code
        self.status = int(status)
        # Extra top-level response fields, e.g. proposal_id on approval_required.
        self.extra = extra


# The one-tap approval loop. A write-class tool call is not executed directly:
# the gateway writes a *proposal* to /opt/data/.hub/proposals, the approvals
# registrar sidecar surfaces it in the Hub, and the owner approves the exact
# bytes. The runtime container never holds Supabase credentials; the gateway
# never talks to Supabase.
PROPOSALS_DIR = HERMES_HOME / ".hub" / "proposals"
APPROVAL_TTL = timedelta(minutes=30)
_PROPOSAL_ID_PATTERN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def write_proposal(
    base_argv: list[str],
    account_id: str,
    action: str,
    digest: str,
    summary: dict[str, Any],
) -> str:
    """Atomically write a 0600 proposal file and return its id."""
    PROPOSALS_DIR.mkdir(parents=True, exist_ok=True)
    try:
        PROPOSALS_DIR.chmod(0o700)
    except OSError:
        pass
    proposal_id = str(uuid.uuid4())
    now = _utcnow()
    document = {
        "id": proposal_id,
        "argv": base_argv,
        "account_id": account_id,
        "digest": digest,
        "action": action,
        "summary": summary,
        "created_at": _iso(now),
        "expires_at": _iso(now + APPROVAL_TTL),
    }
    final = PROPOSALS_DIR / f"{proposal_id}.json"
    scratch = PROPOSALS_DIR / f".{proposal_id}.json.tmp"
    scratch.write_text(json.dumps(document, separators=(",", ":"), sort_keys=True))
    try:
        scratch.chmod(0o600)
    except OSError:
        pass
    scratch.rename(final)
    return proposal_id


def load_proposal(proposal_id: str) -> dict[str, Any] | None:
    path = PROPOSALS_DIR / f"{proposal_id}.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return None


def read_decision(proposal_id: str) -> dict[str, Any] | None:
    path = PROPOSALS_DIR / f"{proposal_id}.decision.json"
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return None


def resolve_approval(
    base_argv: list[str],
    proposal_id: str | None,
    account_id: str,
    action: str,
    digest: str,
    summary: dict[str, Any],
) -> dict[str, Any]:
    """Enforce the approval contract for an approval-class tool call. Returns
    normally only when the call may execute; otherwise raises GatewayError.

    The single-use consume happens *before* execution: an approved email is sent
    at most once even if the call later fails, which for an irreversible send is
    the safer failure than a possible double-send on retry.

    The caller supplies the canonical digest and the PII-minimal summary; this
    function owns every other rule (pending/denied/mismatch/expired/consume-once).
    """
    if proposal_id is None:
        new_id = write_proposal(base_argv, account_id, action, digest, summary=summary)
        raise GatewayError(
            "approval_required",
            "Review this action in your Hermes Hub chat (expires in 30 minutes).",
            HTTPStatus.CONFLICT,
            proposal_id=new_id,
        )
    decision = read_decision(proposal_id)
    if decision is None:
        raise GatewayError(
            "approval_pending",
            "This action is still waiting for your approval in Hermes Hub.",
            HTTPStatus.CONFLICT,
        )
    status = decision.get("status")
    if status == "denied":
        raise GatewayError("approval_denied", "You declined this action in Hermes Hub.", HTTPStatus.FORBIDDEN)
    if status != "approved":
        raise GatewayError(
            "approval_pending",
            "This action is still waiting for your approval in Hermes Hub.",
            HTTPStatus.CONFLICT,
        )
    proposal = load_proposal(proposal_id)
    if proposal is None:
        raise GatewayError("approval_pending", "This approval was already used. Ask again.", HTTPStatus.CONFLICT)
    if proposal.get("digest") != digest:
        raise GatewayError(
            "approval_mismatch",
            "The approved action does not match this command. Ask again.",
            HTTPStatus.CONFLICT,
        )
    expires = _parse_iso(proposal.get("expires_at")) or _utcnow()
    if _utcnow() > expires:
        raise GatewayError("approval_expired", "This approval expired. Ask again.", HTTPStatus.GONE)
    # Consume before executing so the nonce is single-use even under a crash.
    consumed = PROPOSALS_DIR / f"{proposal_id}.consumed.json"
    try:
        (PROPOSALS_DIR / f"{proposal_id}.json").rename(consumed)
    except OSError:
        raise GatewayError("approval_pending", "This approval was already used. Ask again.", HTTPStatus.CONFLICT)
    return decision


# ---------------------------------------------------------------------------
# Composio path (plan review §3b Amendment 2). The agent CLI calls
# /v1/composio/{search,schema,accounts,execute} on this gateway; the gateway
# forwards to the composio-broker container with the per-runtime bearer token
# from its OWN env (HERMES_COMPOSIO_RUNTIME_TOKEN — minted by the provisioner,
# attached only to this sidecar by compose.personal-composio.yaml). The agent
# container never holds that token, and approval-class tools ride exactly the
# same proposal machinery as the Google writes above.
# ---------------------------------------------------------------------------

COMPOSIO_PATH_PREFIX = "/v1/composio/"
COMPOSIO_ENDPOINTS = frozenset({"search", "schema", "accounts", "execute"})
COMPOSIO_BROKER_TIMEOUT = 60
_COMPOSIO_FIELD_LIMIT = 200
_COMPOSIO_SUMMARY_VALUE_LIMIT = 200

# Injectable for tests: a fake broker is a fake opener swapped in here.
_composio_urlopen = urllib.request.urlopen


def composio_config() -> tuple[str, str] | None:
    """(broker_url, runtime_token) from this sidecar's env, or None when the
    Composio path is not enabled for this runtime."""
    url = os.environ.get("HERMES_COMPOSIO_BROKER_URL", "").strip().rstrip("/")
    token = os.environ.get("HERMES_COMPOSIO_RUNTIME_TOKEN", "").strip()
    if not url or not token:
        return None
    return url, token


def composio_policy_entry(toolkit: str, tool: str, version: str) -> dict[str, Any] | None:
    """Policy entry from the read-only mounted policy JSON (the same
    lib/composio/policy-catalog.json the broker enforces), or None when the
    file is not mounted/readable — the broker then stays the sole authority
    and this gateway classifies approval-class tools by reacting to its 403s."""
    path = os.environ.get("HERMES_COMPOSIO_POLICY_FILE", "").strip()
    if not path:
        return None
    try:
        payload = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None
    entries = payload.get("entries") if isinstance(payload, dict) else None
    if not isinstance(entries, list):
        return None
    for entry in entries:
        if (
            isinstance(entry, dict)
            and entry.get("toolkit") == toolkit
            and entry.get("tool") == tool
            and entry.get("version") == version
        ):
            return entry
    return None


def compute_composio_digest(
    toolkit: str, tool: str, version: str, connected_account_id: str, arguments: dict[str, Any]
) -> str:
    """sha256 over canonical sorted JSON of the exact execution request. Same
    approve-what-you-saw anchor as compute_digest(): any edit between proposal
    and execution — including a single argument byte — changes it."""
    canonical = json.dumps(
        {
            "arguments": arguments,
            "connected_account_id": connected_account_id,
            "tool": tool,
            "toolkit": toolkit,
            "version": version,
        },
        separators=(",", ":"),
        sort_keys=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def composio_action_name(entry: dict[str, Any] | None, toolkit: str, tool: str) -> str:
    """The approval action shown on the card: the catalog's approvalAction when
    the policy file is mounted, else a stable composio.* fallback the Hub
    renders with its generic Composio preview."""
    if entry is not None:
        action = entry.get("approvalAction")
        if isinstance(action, str) and action:
            return action
    return f"composio.{toolkit.lower()}.{tool.lower()}"


def build_composio_summary(
    toolkit: str,
    tool: str,
    version: str,
    connected_account_id: str,
    arguments: dict[str, Any],
    entry: dict[str, Any] | None,
) -> dict[str, Any]:
    """PII-minimal card preview: toolkit/tool/account plus a bounded, redacted
    argument summary. Fields the catalog marks redactSummaryFields never appear
    in the proposal file at all — only a redaction marker does."""
    redact: set[str] = set()
    if entry is not None:
        fields = entry.get("redactSummaryFields")
        if isinstance(fields, list):
            redact = {field for field in fields if isinstance(field, str)}
    args_summary: dict[str, str] = {}
    # Reserve space for the explicit shortening notice while adding fields.
    # jsonb::text uses UTF-8 and spaced separators; this representation matches
    # the registration RPC's 4KB byte cap. The execution digest still covers
    # every original argument, including fields omitted from this preview.
    summary: dict[str, Any] = {
        "toolkit": toolkit,
        "tool": tool,
        "version": version,
        "connected_account_id": connected_account_id,
        "arguments": args_summary,
        "preview_truncated": True,
        "omitted_argument_count": len(arguments),
    }
    shortened = False
    for name in sorted(arguments):
        if len(name) > _COMPOSIO_FIELD_LIMIT:
            continue
        if name in redact:
            text = "[redacted]"
        else:
            value = arguments[name]
            text = value if isinstance(value, str) else json.dumps(value, separators=(",", ":"), sort_keys=True)
        if len(text) > _COMPOSIO_SUMMARY_VALUE_LIMIT:
            text = text[:_COMPOSIO_SUMMARY_VALUE_LIMIT - 1] + "…"
            shortened = True
        args_summary[name] = text
        if len(json.dumps(summary, ensure_ascii=False).encode("utf-8")) > 4096:
            del args_summary[name]
    omitted = len(arguments) - len(args_summary)
    if omitted:
        summary["omitted_argument_count"] = omitted
    else:
        del summary["omitted_argument_count"]
    if not shortened and not omitted:
        del summary["preview_truncated"]
    return summary


def composio_broker_request(path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """Forward one request to the broker with this sidecar's bearer token.
    Returns (status, parsed JSON object); the token itself never appears in
    anything handed back to the agent."""
    config = composio_config()
    if config is None:
        raise GatewayError(
            "composio_disabled",
            "Connected app tools are not enabled for this runtime.",
            HTTPStatus.SERVICE_UNAVAILABLE,
        )
    base_url, token = config
    data = json.dumps(body, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(
        f"{base_url}{path}",
        data=data,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )
    try:
        with _composio_urlopen(request, timeout=COMPOSIO_BROKER_TIMEOUT) as response:
            raw = response.read(MAX_OUTPUT_BYTES)
            status = response.status
    except urllib.error.HTTPError as error:
        raw = error.read(MAX_OUTPUT_BYTES) if error.fp is not None else b""
        status = error.code
    except TimeoutError as error:
        raise GatewayError(
            "composio_timeout", "The app-tools broker timed out.", HTTPStatus.GATEWAY_TIMEOUT
        ) from error
    except urllib.error.URLError as error:
        if isinstance(getattr(error, "reason", None), TimeoutError):
            raise GatewayError(
                "composio_timeout", "The app-tools broker timed out.", HTTPStatus.GATEWAY_TIMEOUT
            ) from error
        raise GatewayError(
            "composio_unavailable", "The app-tools broker is unavailable.", HTTPStatus.BAD_GATEWAY
        ) from error
    except OSError as error:
        raise GatewayError(
            "composio_unavailable", "The app-tools broker is unavailable.", HTTPStatus.BAD_GATEWAY
        ) from error
    try:
        payload = json.loads(raw or b"{}")
    except (json.JSONDecodeError, UnicodeDecodeError):
        payload = None
    if not isinstance(payload, dict):
        raise GatewayError(
            "composio_error", "The app-tools broker sent an invalid response.", HTTPStatus.BAD_GATEWAY
        )
    return status, payload


def _composio_field(body: dict[str, Any], name: str) -> str:
    value = body.get(name)
    if not isinstance(value, str) or not value or len(value) > _COMPOSIO_FIELD_LIMIT:
        raise GatewayError("invalid_request", f"Composio request field {name} is invalid.")
    return value


def apply_email_edit(toolkit: str, tool: str, arguments: dict, edit: Any) -> dict:
    """Apply only the owner's saved decision, never edits from tool arguments."""
    invalid = GatewayError("invalid_email_edit", "The saved email edit is invalid. Request a new approval.")
    if toolkit != "gmail" or tool not in ("GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD") or not isinstance(edit, dict):
        raise invalid
    if set(edit) != {"to", "cc", "bcc", "subject", "body"}:
        raise invalid
    import re
    for key in ("to", "cc", "bcc"):
        values = edit[key]
        if not isinstance(values, list) or len(values) > 50 or (key == "to" and not values):
            raise invalid
        if any(not isinstance(value, str) or len(value) > 254 or not re.fullmatch(r"[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+", value) for value in values):
            raise invalid
    if not isinstance(edit["subject"], str) or len(edit["subject"]) > 998 or any(c in edit["subject"] for c in "\r\n\0"):
        raise invalid
    if not isinstance(edit["body"], str) or not edit["body"].strip() or len(edit["body"]) > 16_000 or "\0" in edit["body"]:
        raise invalid
    updated = {**arguments, "recipient_email": edit["to"][0], "extra_recipients": edit["to"][1:], "cc": edit["cc"], "bcc": edit["bcc"]}
    updated["message_body" if tool == "GMAIL_REPLY_TO_THREAD" else "body"] = edit["body"]
    if tool == "GMAIL_SEND_EMAIL":
        updated["subject"] = edit["subject"]
    # The editor is plain text; never interpret user text as HTML markup.
    updated["is_html"] = False
    return updated


def composio_execute(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """The execute flow: policy-classify, gate approval-class tools behind the
    existing one-tap proposal loop (consume-before-execute), then forward to
    the broker. The gateway never logs arguments and never surfaces its token."""
    toolkit = _composio_field(body, "toolkit")
    tool = _composio_field(body, "tool")
    version = _composio_field(body, "version")
    account = _composio_field(body, "connected_account_id")
    arguments = body.get("arguments", {})
    if not isinstance(arguments, dict):
        raise GatewayError("invalid_request", "Composio arguments must be a JSON object.")
    proposal_id = body.get("proposal_id")
    if proposal_id is not None and (
        not isinstance(proposal_id, str) or not _PROPOSAL_ID_PATTERN.match(proposal_id)
    ):
        raise GatewayError("invalid_request", "--proposal id is invalid.")
    if composio_config() is None:
        raise GatewayError(
            "composio_disabled",
            "Connected app tools are not enabled for this runtime.",
            HTTPStatus.SERVICE_UNAVAILABLE,
        )
    entry = composio_policy_entry(toolkit, tool, version)
    digest = compute_composio_digest(toolkit, tool, version, account, arguments)
    action = composio_action_name(entry, toolkit, tool)
    summary = build_composio_summary(toolkit, tool, version, account, arguments, entry)
    # The proposal's argv is a canonical descriptor, not a runnable command —
    # the digest above is what binds the approved bytes (incl. arguments).
    pseudo_argv = ["composio", toolkit, tool, version]
    forward = {
        "toolkit": toolkit,
        "tool": tool,
        "version": version,
        "connected_account_id": account,
        "arguments": arguments,
    }
    if proposal_id is not None:
        # Use the exact decision snapshot that authorized consumption. A second
        # read could race decision sync and send the original instead of edits.
        decision = resolve_approval(pseudo_argv, proposal_id, account, action, digest=digest, summary=summary)
        if decision.get("email_edit") is not None:
            forward["arguments"] = apply_email_edit(toolkit, tool, arguments, decision["email_edit"])
        forward["approval_proposal_id"] = proposal_id
        return composio_broker_request("/v1/execute", forward)
    if entry is not None and entry.get("decision") == "approval":
        # Known approval-class tool: write the proposal without spending a
        # broker call. Raises approval_required (409) with the proposal id.
        resolve_approval(pseudo_argv, None, account, action, digest=digest, summary=summary)
    status, payload = composio_broker_request("/v1/execute", forward)
    if status == 403 and payload.get("error") == "approval_required":
        # Policy file not mounted here: the broker is the authority. Turn its
        # refusal into the standard 409 + proposal contract the agent knows.
        resolve_approval(pseudo_argv, None, account, action, digest=digest, summary=summary)
    return status, payload



# ---------------------------------------------------------------------------
# MCP surface. The same four operations the CLI exposes, offered the way the
# upstream agent natively discovers tools: the provisioner registers this
# sidecar in config.yaml as `mcp_servers.apps`, so `search`/`schema`/
# `accounts`/`execute` show up in the agent's own tool list (as
# mcp__apps__search etc.), in `hermes tools`, and in tool_search — instead of
# relying on the agent reading a SKILL.md and shelling out to app_tools.py.
# Same bearer, same broker forward, same approval contract; nothing here is a
# second execution path, it is the first path with a native front door.
#
# Transport: MCP Streamable HTTP, JSON-RPC 2.0 over POST, plain JSON
# responses (no SSE; the server never pushes). GET/HEAD answer 405, which
# both the spec and the upstream client's content-type preflight accept.
# ---------------------------------------------------------------------------

MCP_PATH = "/mcp"
MCP_SERVER_INFO = {"name": "hermes-connected-apps", "version": "1"}
MCP_PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
MCP_DEFAULT_PROTOCOL_VERSION = "2025-03-26"
# Final bound on what a single tool result may put into conversation context;
# the broker already truncates per-tool, this is the belt to its braces.
MCP_RESULT_LIMIT_CHARS = 256_000
_MCP_TOOL_FIELD = {"type": "string", "minLength": 1, "maxLength": _COMPOSIO_FIELD_LIMIT}

MCP_INSTRUCTIONS = (
    "These tools reach the apps the owner connected in Hermes Hub → Connections "
    "(Gmail, GitHub, Slack, Notion, LinkedIn, …). Always work in this order: "
    "search → schema → accounts → execute. Never guess tool slugs: only tools "
    "returned by search exist. Always pass an explicit connected_account_id from "
    "accounts; if several accounts match, ask the owner which one. Reads run "
    "immediately. Writes return status \"approval_required\" with a proposal_id: "
    "tell the owner to review the expanded confirmation card in this chat "
    "(expires in 30 minutes). Do not send them to a separate approval page or "
    "ask for a second text confirmation. Call execute again with the IDENTICAL arguments plus "
    "approval_proposal_id once they approve. Summarize results; never paste large "
    "raw payloads into the conversation."
)

MCP_TOOLS: list[dict[str, Any]] = [
    {
        "name": "search",
        "description": (
            "Find connected-app tools the owner is allowed to use. Describe the task in "
            "plain words (\"read my unread email\", \"create a github issue\"); optionally "
            "scope to one toolkit slug. Each hit carries toolkit, tool, version and its "
            "decision (read runs now; approval needs the owner's one-tap). Run this first — "
            "a tool that is not listed does not exist."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "maxLength": 500, "description": "What you want to do, in plain words."},
                "toolkit": {"type": "string", "maxLength": _COMPOSIO_FIELD_LIMIT, "description": "Optional toolkit slug such as gmail or github."},
            },
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "title": "Search connected-app tools"},
    },
    {
        "name": "schema",
        "description": (
            "Input schema for one tool found by search, so arguments are right on the "
            "first try. Pass the exact toolkit, tool and version from the search hit."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"toolkit": _MCP_TOOL_FIELD, "tool": _MCP_TOOL_FIELD, "version": _MCP_TOOL_FIELD},
            "required": ["toolkit", "tool", "version"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "title": "Connected-app tool schema"},
    },
    {
        "name": "accounts",
        "description": (
            "The owner's connected accounts, each with its connected_account_id and a "
            "masked identity hint (which mailbox, which GitHub login). execute requires "
            "one of these ids — there is no default account. Before saying an app or "
            "mailbox is not connected, check here."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {"toolkit": {"type": "string", "maxLength": _COMPOSIO_FIELD_LIMIT, "description": "Optional toolkit slug filter."}},
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": True, "title": "Connected accounts"},
    },
    {
        "name": "execute",
        "description": (
            "Run one connected-app tool against one explicit account. Reads return the "
            "provider result. Write-class tools return status \"approval_required\" with "
            "a proposal_id instead of running: explain the action to the owner, wait for "
            "their approval in the confirmation card in your Hermes Hub chat, then call execute again with the "
            "identical toolkit/tool/version/account/arguments plus approval_proposal_id. "
            "Changing any argument invalidates the approval. \"approval_pending\" means "
            "keep waiting with the same id."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "toolkit": _MCP_TOOL_FIELD,
                "tool": _MCP_TOOL_FIELD,
                "version": _MCP_TOOL_FIELD,
                "connected_account_id": _MCP_TOOL_FIELD,
                "arguments": {"type": "object", "description": "Tool arguments per schema.", "additionalProperties": True},
                "approval_proposal_id": {"type": "string", "description": "Only on the re-run after the owner approved a proposal."},
            },
            "required": ["toolkit", "tool", "version", "connected_account_id"],
            "additionalProperties": False,
        },
        "annotations": {"readOnlyHint": False, "destructiveHint": False, "title": "Execute a connected-app tool"},
    },
]
MCP_TOOL_NAMES = frozenset(tool["name"] for tool in MCP_TOOLS)


class McpInvalidParams(ValueError):
    """Raised for a malformed tools/call so it maps to JSON-RPC -32602."""


def mcp_negotiate_version(requested: Any) -> str:
    return requested if isinstance(requested, str) and requested in MCP_PROTOCOL_VERSIONS else MCP_DEFAULT_PROTOCOL_VERSION


def _mcp_text(payload: Any) -> str:
    text = json.dumps(payload, indent=2, sort_keys=True)
    if len(text) > MCP_RESULT_LIMIT_CHARS:
        text = json.dumps({"truncated": True, "total_chars": len(text), "hint": "Narrow the request (filters, pagination) instead of retrying."})
    return text


def mcp_tool_result(payload: dict[str, Any], *, is_error: bool = False) -> dict[str, Any]:
    result: dict[str, Any] = {"content": [{"type": "text", "text": _mcp_text(payload)}]}
    if is_error:
        result["isError"] = True
    else:
        result["structuredContent"] = payload
    return result


def _mcp_optional_str(arguments: dict[str, Any], name: str, limit: int) -> str | None:
    value = arguments.get(name)
    if value is None:
        return None
    if not isinstance(value, str) or len(value) > limit:
        raise McpInvalidParams(f"{name} must be a string of at most {limit} characters.")
    return value or None


def mcp_call_tool(name: str, arguments: Any) -> dict[str, Any]:
    """Map one tools/call onto the existing gateway operations. Gateway and
    broker refusals become tool results the model can act on; the approval
    contract is surfaced as a status, not an error, because it is the normal
    outcome for a write."""
    if name not in MCP_TOOL_NAMES:
        raise McpInvalidParams(f"Unknown tool: {name}")
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        raise McpInvalidParams("Tool arguments must be an object.")
    try:
        if name == "search":
            body: dict[str, Any] = {}
            query = _mcp_optional_str(arguments, "query", 500)
            toolkit = _mcp_optional_str(arguments, "toolkit", _COMPOSIO_FIELD_LIMIT)
            if query:
                body["query"] = query
            if toolkit:
                body["toolkit"] = toolkit
            status, payload = composio_broker_request("/v1/search", body)
        elif name == "schema":
            body = {field: _composio_field(arguments, field) for field in ("toolkit", "tool", "version")}
            status, payload = composio_broker_request("/v1/schema", body)
        elif name == "accounts":
            toolkit = _mcp_optional_str(arguments, "toolkit", _COMPOSIO_FIELD_LIMIT)
            status, payload = composio_broker_request("/v1/accounts", {"toolkit": toolkit} if toolkit else {})
        else:
            body = {
                "toolkit": arguments.get("toolkit"),
                "tool": arguments.get("tool"),
                "version": arguments.get("version"),
                "connected_account_id": arguments.get("connected_account_id"),
                "arguments": arguments.get("arguments", {}),
            }
            proposal_id = arguments.get("approval_proposal_id")
            if proposal_id is not None:
                body["proposal_id"] = proposal_id
            status, payload = composio_execute(body)
    except GatewayError as error:
        if error.code in ("approval_required", "approval_pending"):
            outcome = {"status": error.code, "message": str(error), **error.extra}
            if error.code == "approval_required":
                outcome["next_step"] = (
                    "Tell the owner what this will do and that it waits in the confirmation card in your Hermes Hub chat. "
                    "After they approve, call execute again with the identical arguments and "
                    f"approval_proposal_id={error.extra.get('proposal_id')}."
                )
            return mcp_tool_result(outcome)
        return mcp_tool_result({"error": error.code, "message": str(error), **error.extra}, is_error=True)
    if status >= 400:
        return mcp_tool_result(payload, is_error=True)
    return mcp_tool_result(payload)


def _mcp_error(request_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def mcp_dispatch(message: Any) -> dict[str, Any] | None:
    """Handle one JSON-RPC message. Returns the response object, or None for a
    notification (which gets a bare 202)."""
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
        return _mcp_error(message.get("id") if isinstance(message, dict) else None, -32600, "Invalid JSON-RPC request.")
    method = message["method"]
    request_id = message.get("id")
    params = message.get("params") or {}
    if not isinstance(params, dict):
        return _mcp_error(request_id, -32602, "params must be an object.")
    is_notification = "id" not in message
    if method.startswith("notifications/"):
        return None
    if is_notification:
        return None
    if method == "initialize":
        return {"jsonrpc": "2.0", "id": request_id, "result": {
            "protocolVersion": mcp_negotiate_version(params.get("protocolVersion")),
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": MCP_SERVER_INFO,
            "instructions": MCP_INSTRUCTIONS,
        }}
    if method == "ping":
        return {"jsonrpc": "2.0", "id": request_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": request_id, "result": {"tools": MCP_TOOLS}}
    if method == "tools/call":
        name = params.get("name")
        if not isinstance(name, str):
            return _mcp_error(request_id, -32602, "tools/call needs a tool name.")
        try:
            result = mcp_call_tool(name, params.get("arguments"))
        except McpInvalidParams as error:
            return _mcp_error(request_id, -32602, str(error))
        except GatewayError as error:
            # Validation raised outside mcp_call_tool's own handling (e.g. a
            # bad execute field) — still a tool-level outcome, not a protocol one.
            result = mcp_tool_result({"error": error.code, "message": str(error), **error.extra}, is_error=True)
        except Exception:
            result = mcp_tool_result({"error": "composio_failed", "message": "App tool execution failed."}, is_error=True)
        return {"jsonrpc": "2.0", "id": request_id, "result": result}
    return _mcp_error(request_id, -32601, f"Method not found: {method}")


class Handler(BaseHTTPRequestHandler):
    server_version = "HawalaPersonalToolGateway/1"

    def log_message(self, format: str, *args: object) -> None:
        return

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _is_mcp_path(self) -> bool:
        return self.path.split("?", 1)[0].rstrip("/") == MCP_PATH

    def send_mcp_method_not_allowed(self, *, with_body: bool) -> None:
        # The server never pushes, so there is no SSE stream to open. 405 is
        # what the spec prescribes and what the upstream client's preflight
        # treats as "not a web page, let the real handshake decide".
        body = b'{"error":"method_not_allowed"}' if with_body else b""
        self.send_response(HTTPStatus.METHOD_NOT_ALLOWED)
        self.send_header("Allow", "POST")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_HEAD(self) -> None:  # noqa: N802
        if self._is_mcp_path():
            self.send_mcp_method_not_allowed(with_body=False)
            return
        self.send_response(HTTPStatus.NOT_FOUND)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def handle_mcp(self) -> None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > MAX_BODY_BYTES:
                raise ValueError("body size")
            raw = self.rfile.read(length) if length else b""
            if not raw:
                raise ValueError("empty body")
            message = json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
            self.send_json(HTTPStatus.BAD_REQUEST, _mcp_error(None, -32700, "Parse error."))
            return
        if isinstance(message, list):
            if not message:
                self.send_json(HTTPStatus.BAD_REQUEST, _mcp_error(None, -32600, "Empty batch."))
                return
            responses = [response for response in (mcp_dispatch(item) for item in message) if response is not None]
            if not responses:
                self.send_mcp_accepted()
                return
            self.send_json_list(HTTPStatus.OK, responses)
            return
        response = mcp_dispatch(message)
        if response is None:
            self.send_mcp_accepted()
            return
        self.send_json(HTTPStatus.OK, response)

    def send_mcp_accepted(self) -> None:
        self.send_response(HTTPStatus.ACCEPTED)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def send_json_list(self, status: int, payload: list[dict[str, Any]]) -> None:
        body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self._is_mcp_path():
            self.send_mcp_method_not_allowed(with_body=True)
            return
        if self.path != "/healthz":
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return
        # "configured" is now about the Composio broker, not local credential
        # files: this gateway no longer executes anything itself, it forwards.
        self.send_json(HTTPStatus.OK, {
            "configured": composio_config() is not None,
            "mcp": MCP_PATH,
            "status": "ok",
        })

    def handle_composio(self, endpoint: str) -> None:
        if endpoint not in COMPOSIO_ENDPOINTS:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > MAX_BODY_BYTES:
                raise GatewayError("invalid_request", "Request body size is invalid.")
            payload = json.loads(self.rfile.read(length)) if length else {}
            if not isinstance(payload, dict):
                raise GatewayError("invalid_request", "Request body must be a JSON object.")
            if endpoint == "execute":
                status, result = composio_execute(payload)
            else:
                # search / schema / accounts are read-only pass-throughs; the
                # broker enforces policy and account ownership server-side.
                status, result = composio_broker_request(f"/v1/{endpoint}", payload)
            self.send_json(status, result)
        except GatewayError as error:
            self.send_json(error.status, {"error": error.code, "message": str(error), **error.extra})
        except (json.JSONDecodeError, ValueError):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_request", "message": "Request must be valid JSON."})
        except Exception:
            self.send_json(HTTPStatus.BAD_GATEWAY, {"error": "composio_failed", "message": "App tool execution failed."})

    def do_POST(self) -> None:  # noqa: N802
        # Inbound bearer first, before any routing, so every execute path is
        # gated (H1). The agent-side CLI (personal_composio_cli) sends it.
        if not bearer_authorized(self.headers.get("Authorization")):
            self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
            return
        if self.path.startswith(COMPOSIO_PATH_PREFIX):
            self.handle_composio(self.path[len(COMPOSIO_PATH_PREFIX):])
            return
        if self._is_mcp_path():
            self.handle_mcp()
            return
        self.send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})


def main() -> None:
    # Fail closed: a gateway that binds 0.0.0.0 without a usable token would be
    # exactly the unauthenticated surface this token exists to remove.
    if len(TOOL_GATEWAY_TOKEN) < 32:
        raise RuntimeError("HERMES_TOOL_GATEWAY_TOKEN must contain at least 32 characters")
    host = os.environ.get("HERMES_TOOL_GATEWAY_HOST", "0.0.0.0")
    port = int(os.environ.get("HERMES_TOOL_GATEWAY_PORT", "8788"))
    ThreadingHTTPServer((host, port), Handler).serve_forever()


if __name__ == "__main__":
    main()
