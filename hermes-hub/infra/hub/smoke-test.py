#!/usr/bin/env python3
"""Authenticated loopback smoke test for a side-by-side Hermes Hub deployment.

The chat probe deliberately follows the browser's exact-once contract: one
membership-scoped recovery principal, one UUID command id, a terminal SSE
frame, and then an authoritative command-ledger GET using that same identity.
Public output is metadata-only and never contains the probe, reply, cookies,
tokens, recovery principal, or command id.
"""

from __future__ import annotations

import argparse
import base64
import codecs
from dataclasses import dataclass
import hashlib
import json
import pathlib
import time
from typing import Any, Iterable
import urllib.error
import urllib.parse
import urllib.request
import uuid


PROBE_MESSAGE = "Reply with exactly: DIRECT_RUNTIME_OK"
PROBE_REPLY = "DIRECT_RUNTIME_OK"
ACTIVE_COMMAND_STATES = frozenset(("accepted", "running", "stopping"))
TERMINAL_COMMAND_STATES = frozenset(
    ("succeeded", "failed", "blocked", "cancelled", "resolved", "uncertain")
)
STREAM_FAILURE_EVENTS = frozenset(("error", "run.failed", "run.cancelled"))
STREAM_PROTOCOL_ERROR = "__protocol_error__"


class SmokeFailure(Exception):
    """Fail-closed result whose public fields are safe for release logs."""

    def __init__(
        self,
        category: str,
        phase: str,
        *,
        exit_code: int,
        http_status: int | None = None,
    ) -> None:
        super().__init__(category)
        self.category = category
        self.phase = phase
        self.exit_code = exit_code
        self.http_status = http_status

    def public_result(self) -> dict[str, Any]:
        return {
            "failure": self.category,
            **({"http_status": self.http_status} if self.http_status is not None else {}),
            "phase": self.phase,
            "result": "failed",
        }


@dataclass(frozen=True)
class ChatStreamResult:
    classification: str
    terminal_seen: bool


@dataclass(frozen=True)
class CommandStatusResult:
    classification: str
    state: str


def read_env(path: pathlib.Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key] = value.strip().strip("\"'")
    return values


def request_json(
    url: str,
    *,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    method: str | None = None,
    timeout: float = 30,
) -> tuple[int, Any]:
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read()
        return response.status, json.loads(raw) if raw else None


def _error_payload(error: urllib.error.HTTPError) -> Any:
    try:
        raw = error.read(65_536)
        return json.loads(raw) if raw else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError):
        return None


def classify_http_failure(status: int, payload: Any, phase: str) -> str:
    state = payload.get("state") if isinstance(payload, dict) else None
    if state == "identity_changed":
        return "identity_changed"
    if state == "uncertain":
        return "predecessor_uncertain"
    if status == 401:
        return "authentication_rejected"
    if status == 403:
        return "membership_forbidden"
    if status == 404:
        return "command_missing" if phase == "command_status" else "not_found"
    if status == 409:
        return "conflict"
    if status == 429:
        return "rate_limited"
    if status >= 500:
        return "service_unavailable"
    return "request_rejected"


def checked_request_json(
    url: str,
    *,
    phase: str,
    exit_code: int,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    method: str | None = None,
    timeout: float = 30,
) -> tuple[int, Any]:
    try:
        return request_json(
            url,
            body=body,
            headers=headers,
            method=method,
            timeout=timeout,
        )
    except urllib.error.HTTPError as error:
        payload = _error_payload(error)
        raise SmokeFailure(
            classify_http_failure(error.code, payload, phase),
            phase,
            exit_code=exit_code,
            http_status=error.code,
        ) from None
    except (TimeoutError, urllib.error.URLError, OSError):
        raise SmokeFailure("transport_unavailable", phase, exit_code=exit_code) from None
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError):
        raise SmokeFailure("invalid_json_response", phase, exit_code=exit_code) from None


def session_cookie(supabase_url: str, session: dict[str, Any]) -> str:
    hostname = urllib.parse.urlparse(supabase_url).hostname
    if not hostname:
        raise SmokeFailure("invalid_supabase_url", "configuration", exit_code=2)
    project_ref = hostname.split(".", 1)[0]
    raw = json.dumps(session, separators=(",", ":")).encode()
    encoded = "base64-" + base64.urlsafe_b64encode(raw).decode().rstrip("=")
    name = f"sb-{project_ref}-auth-token"
    chunks = [encoded[index:index + 3180] for index in range(0, len(encoded), 3180)]
    if len(chunks) == 1:
        return f"{name}={chunks[0]}"
    return "; ".join(f"{name}.{index}={chunk}" for index, chunk in enumerate(chunks))


def session_user_id(session: Any) -> str:
    user = session.get("user") if isinstance(session, dict) else None
    user_id = user.get("id") if isinstance(user, dict) else None
    if not isinstance(user_id, str) or not user_id:
        raise SmokeFailure("session_identity_missing", "authentication", exit_code=2)
    return user_id


def chat_recovery_principal(organization_id: str, user_id: str) -> str:
    return hashlib.sha256(
        f"hermes-chat-recovery-v1:{organization_id}:{user_id}".encode()
    ).hexdigest()


def membership_url(supabase_url: str, user_id: str) -> str:
    query = urllib.parse.urlencode(
        {
            "select": "organization_id,user_id",
            "status": "eq.active",
            "user_id": f"eq.{user_id}",
        }
    )
    return f"{supabase_url}/rest/v1/memberships?{query}"


def resolve_active_organization(
    supabase_url: str,
    user_id: str,
    database_headers: dict[str, str],
) -> str:
    _, payload = checked_request_json(
        membership_url(supabase_url, user_id),
        headers=database_headers,
        phase="membership",
        exit_code=2,
    )
    if not isinstance(payload, list):
        raise SmokeFailure("invalid_membership_response", "membership", exit_code=2)
    if len(payload) != 1:
        category = "membership_missing" if not payload else "membership_ambiguous"
        raise SmokeFailure(category, "membership", exit_code=2)
    membership = payload[0]
    if not isinstance(membership, dict) or membership.get("user_id") != user_id:
        raise SmokeFailure("membership_identity_mismatch", "membership", exit_code=2)
    organization_id = membership.get("organization_id")
    if not isinstance(organization_id, str) or not organization_id:
        raise SmokeFailure("membership_organization_missing", "membership", exit_code=2)
    return organization_id


def status_url(base_url: str, workspace: str, recovery_principal: str) -> str:
    query = urllib.parse.urlencode(
        {"principal": recovery_principal, "workspace": workspace}
    )
    return f"{base_url}/api/hermes/status?{query}"


def new_chat_command_id() -> str:
    return str(uuid.uuid4())


def build_chat_payload(
    *,
    command_id: str,
    conversation_id: str,
    recovery_principal: str,
    workspace: str,
    message: str = PROBE_MESSAGE,
) -> dict[str, Any]:
    return {
        "attachments": [],
        "commandId": command_id,
        "conversationId": conversation_id,
        "goalMode": False,
        "message": message,
        "recoveryPrincipal": recovery_principal,
        "workspaceMode": workspace,
    }


def build_chat_request(
    base_url: str,
    payload: dict[str, Any],
    cookie: str,
) -> urllib.request.Request:
    return urllib.request.Request(
        f"{base_url}/api/hermes/chat",
        data=json.dumps(payload).encode(),
        headers={
            "Accept": "text/event-stream",
            "Content-Type": "application/json",
            "Cookie": cookie,
        },
        method="POST",
    )


def command_status_url(
    base_url: str,
    *,
    command_id: str,
    conversation_id: str,
    recovery_principal: str,
    workspace: str,
) -> str:
    query = urllib.parse.urlencode(
        {
            "conversation": conversation_id,
            "principal": recovery_principal,
            "workspace": workspace,
        }
    )
    encoded_command_id = urllib.parse.quote(command_id, safe="")
    return f"{base_url}/api/hermes/chat/{encoded_command_id}?{query}"


class SseDecoder:
    """Incremental SSE decoder that keeps malformed frames non-fatal."""

    def __init__(self) -> None:
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._pending = ""
        self._trailing_cr = False

    def push(self, chunk: bytes, *, final: bool = False) -> list[tuple[str, dict[str, Any]]]:
        text = self._decoder.decode(chunk, final=final)
        if self._trailing_cr:
            text = "\r" + text
            self._trailing_cr = False
        if not final and text.endswith("\r"):
            text = text[:-1]
            self._trailing_cr = True
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        self._pending += text
        frames = self._pending.split("\n\n")
        if final:
            self._pending = ""
        else:
            self._pending = frames.pop()
        events = [self._parse_frame(frame) for frame in frames if frame.strip()]
        if final and self._pending.strip():
            events.append(self._parse_frame(self._pending))
            self._pending = ""
        return [event for event in events if event is not None]

    @staticmethod
    def _parse_frame(frame: str) -> tuple[str, dict[str, Any]] | None:
        event_name = "message"
        data_lines: list[str] = []
        for line in frame.split("\n"):
            if line.startswith(":"):
                continue
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
        if not data_lines:
            return None
        try:
            payload = json.loads("\n".join(data_lines))
        except (json.JSONDecodeError, ValueError):
            return STREAM_PROTOCOL_ERROR, {}
        if not isinstance(payload, dict):
            return STREAM_PROTOCOL_ERROR, {}
        return event_name, payload


class ChatStreamTracker:
    def __init__(self, expected_reply: str) -> None:
        self._expected_reply = expected_reply
        self._failure_seen = False
        self._protocol_error = False
        self._reply_matches = False
        self._terminal_count = 0

    def observe(self, event_name: str, payload: dict[str, Any]) -> None:
        if event_name == STREAM_PROTOCOL_ERROR:
            self._protocol_error = True
            return
        if event_name in STREAM_FAILURE_EVENTS:
            self._failure_seen = True
            return
        if event_name != "assistant.completed":
            return
        self._terminal_count += 1
        content = payload.get("content")
        if not isinstance(content, str):
            self._protocol_error = True
            return
        self._reply_matches = content.strip() == self._expected_reply

    def finish(self) -> ChatStreamResult:
        terminal_seen = self._terminal_count > 0
        if self._protocol_error or self._terminal_count > 1:
            return ChatStreamResult("protocol_error", terminal_seen)
        if self._failure_seen:
            return ChatStreamResult("uncertain", terminal_seen)
        if not terminal_seen:
            return ChatStreamResult("incomplete", False)
        if not self._reply_matches:
            return ChatStreamResult("answer_mismatch", True)
        return ChatStreamResult("succeeded", True)


def classify_chat_stream(
    chunks: Iterable[bytes],
    expected_reply: str = PROBE_REPLY,
) -> ChatStreamResult:
    decoder = SseDecoder()
    tracker = ChatStreamTracker(expected_reply)
    for chunk in chunks:
        for event_name, payload in decoder.push(chunk):
            tracker.observe(event_name, payload)
    for event_name, payload in decoder.push(b"", final=True):
        tracker.observe(event_name, payload)
    return tracker.finish()


def consume_chat_stream(response: Any) -> ChatStreamResult:
    def chunks() -> Iterable[bytes]:
        while True:
            chunk = response.read(4096)
            if not chunk:
                return
            yield chunk

    return classify_chat_stream(chunks())


def classify_command_status(
    payload: Any,
    *,
    command_id: str,
    expected_reply: str = PROBE_REPLY,
) -> CommandStatusResult:
    if not isinstance(payload, dict):
        return CommandStatusResult("invalid_response", "invalid")
    if payload.get("commandId") != command_id:
        return CommandStatusResult("command_identity_mismatch", "invalid")
    state = payload.get("state")
    if not isinstance(state, str) or state not in ACTIVE_COMMAND_STATES | TERMINAL_COMMAND_STATES:
        return CommandStatusResult("invalid_response", "invalid")
    answer = payload.get("answer")
    reviewed = payload.get("reviewed")
    if answer is not None and not isinstance(answer, str):
        return CommandStatusResult("invalid_response", state)
    if reviewed is not None and not isinstance(reviewed, bool):
        return CommandStatusResult("invalid_response", state)
    if state in ACTIVE_COMMAND_STATES:
        return CommandStatusResult("pending", state)
    if state == "succeeded":
        if isinstance(answer, str) and answer.strip() == expected_reply:
            return CommandStatusResult("succeeded", state)
        if isinstance(answer, str) and answer:
            return CommandStatusResult("answer_mismatch", state)
        if reviewed is True:
            return CommandStatusResult("resolved", state)
        return CommandStatusResult("result_unavailable", state)
    return CommandStatusResult(state, state)


def wait_for_authoritative_command(
    base_url: str,
    *,
    command_id: str,
    conversation_id: str,
    cookie: str,
    recovery_principal: str,
    workspace: str,
    timeout_seconds: float = 30,
) -> CommandStatusResult:
    url = command_status_url(
        base_url,
        command_id=command_id,
        conversation_id=conversation_id,
        recovery_principal=recovery_principal,
        workspace=workspace,
    )
    deadline = time.monotonic() + timeout_seconds
    delay = 0.25
    last_failure: SmokeFailure | None = None
    while True:
        try:
            _, payload = checked_request_json(
                url,
                headers={"Cookie": cookie},
                phase="command_status",
                exit_code=4,
            )
            last_failure = None
        except SmokeFailure as failure:
            if failure.category not in {
                "command_missing",
                "service_unavailable",
                "transport_unavailable",
            }:
                raise
            last_failure = failure
        else:
            result = classify_command_status(payload, command_id=command_id)
            if result.classification != "pending":
                return result
        if time.monotonic() >= deadline:
            if last_failure is not None:
                raise last_failure
            raise SmokeFailure("command_status_timeout", "command_status", exit_code=4)
        time.sleep(delay)
        delay = min(delay * 2, 2.0)


def require_list(payload: Any, phase: str) -> list[Any]:
    if not isinstance(payload, list):
        raise SmokeFailure("invalid_database_response", phase, exit_code=4)
    return payload


def run(args: argparse.Namespace) -> int:
    hub = read_env(args.hub_env)
    worker = read_env(args.worker_env)
    supabase_url = hub["NEXT_PUBLIC_SUPABASE_URL"]
    publishable_key = hub["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]
    if args.admin_env and args.email:
        admin = read_env(args.admin_env)
        secret_key = admin["SUPABASE_SECRET_KEY"]
        _, generated = checked_request_json(
            f"{supabase_url}/auth/v1/admin/generate_link",
            body={"type": "magiclink", "email": args.email},
            headers={
                "apikey": secret_key,
                "Authorization": f"Bearer {secret_key}",
                "Content-Type": "application/json",
            },
            phase="authentication",
            exit_code=2,
        )
        token_hash = generated.get("hashed_token") if isinstance(generated, dict) else None
        if not token_hash and isinstance(generated, dict):
            properties = generated.get("properties")
            token_hash = properties.get("hashed_token") if isinstance(properties, dict) else None
        if not isinstance(token_hash, str) or not token_hash:
            raise SmokeFailure("magic_link_token_missing", "authentication", exit_code=2)
        _, session = checked_request_json(
            f"{supabase_url}/auth/v1/verify",
            body={"type": "magiclink", "token_hash": token_hash},
            headers={"apikey": publishable_key, "Content-Type": "application/json"},
            phase="authentication",
            exit_code=2,
        )
    else:
        _, session = checked_request_json(
            f"{supabase_url}/auth/v1/token?grant_type=password",
            body={"email": worker["BRIDGE_EMAIL"], "password": worker["BRIDGE_PASSWORD"]},
            headers={"apikey": publishable_key, "Content-Type": "application/json"},
            phase="authentication",
            exit_code=2,
        )
    if not isinstance(session, dict):
        raise SmokeFailure("invalid_session_response", "authentication", exit_code=2)
    access_token = session.get("access_token")
    if not isinstance(access_token, str) or not access_token:
        raise SmokeFailure("session_token_missing", "authentication", exit_code=2)
    user_id = session_user_id(session)
    database_headers = {
        "Authorization": f"Bearer {access_token}",
        "apikey": publishable_key,
    }
    organization_id = resolve_active_organization(
        supabase_url,
        user_id,
        database_headers,
    )
    recovery_principal = chat_recovery_principal(organization_id, user_id)
    cookie = session_cookie(supabase_url, session)
    headers = {"Cookie": cookie}

    status_code, status_body = checked_request_json(
        status_url(args.base_url, args.workspace, recovery_principal),
        headers=headers,
        phase="runtime_status",
        exit_code=2,
    )
    if not isinstance(status_body, dict) or status_body.get("connected") is not True:
        raise SmokeFailure("runtime_disconnected", "runtime_status", exit_code=2)
    health = status_body.get("health")
    transport = health.get("transport") if isinstance(health, dict) else None
    print(json.dumps({
        "connected": True,
        "status": status_code,
        "transport": transport if isinstance(transport, str) else None,
    }, sort_keys=True))

    if not args.chat:
        return 0

    # Stable per-workspace probe conversation instead of a fresh uuid every
    # deploy. Resetting it avoids accumulating cross-upstream replay history.
    conversation_id = f"hub-smoke-{args.workspace}"
    query = urllib.parse.urlencode({
        "conversation_id": f"eq.{conversation_id}",
        "select": "id",
    })
    _, before_payload = checked_request_json(
        f"{supabase_url}/rest/v1/runtime_jobs?{query}",
        headers=database_headers,
        phase="central_store",
        exit_code=4,
    )
    before = require_list(before_payload, "central_store")

    try:
        checked_request_json(
            f"{args.base_url}/api/hermes/conversations/{conversation_id}"
            f"?workspace={args.workspace}",
            headers=headers,
            method="DELETE",
            phase="conversation_reset",
            exit_code=3,
        )
    except SmokeFailure as failure:
        if failure.http_status != 404:
            raise

    command_id = new_chat_command_id()
    payload = build_chat_payload(
        command_id=command_id,
        conversation_id=conversation_id,
        recovery_principal=recovery_principal,
        workspace=args.workspace,
    )
    chat_request = build_chat_request(args.base_url, payload, cookie)
    chat_status: int | None = None
    stream_failure: SmokeFailure | None = None
    stream_result = ChatStreamResult("incomplete", False)
    try:
        with urllib.request.urlopen(chat_request, timeout=180) as response:
            chat_status = response.status
            content_type = response.headers.get("Content-Type", "")
            returned_command_id = response.headers.get("X-Hermes-Command-Id")
            returned_conversation_id = response.headers.get("X-Hermes-Conversation-Id")
            if not content_type.lower().startswith("text/event-stream"):
                stream_failure = SmokeFailure(
                    "unexpected_chat_content_type",
                    "chat_stream",
                    exit_code=3,
                )
            elif returned_command_id != command_id or returned_conversation_id != conversation_id:
                stream_failure = SmokeFailure(
                    "chat_identity_mismatch",
                    "chat_stream",
                    exit_code=3,
                )
            # Drain even a malformed response. Closing an admitted POST early
            # only detaches this client; the runtime can still complete and
            # must be reconciled through the same command id below.
            stream_result = consume_chat_stream(response)
    except urllib.error.HTTPError as error:
        error_payload = _error_payload(error)
        category = classify_http_failure(error.code, error_payload, "chat_admission")
        admission_failure = SmokeFailure(
            category,
            "chat_admission",
            exit_code=3,
            http_status=error.code,
        )
        # A definitive client-side rejection means nothing was admitted. A
        # server/transport failure is ambiguous after POST; retain this failure
        # but still consult the ledger with the same id before returning.
        if category != "service_unavailable":
            raise admission_failure from None
        stream_failure = admission_failure
    except (TimeoutError, urllib.error.URLError, OSError):
        stream_failure = SmokeFailure(
            "transport_unavailable",
            "chat_stream",
            exit_code=3,
        )

    authoritative = wait_for_authoritative_command(
        args.base_url,
        command_id=command_id,
        conversation_id=conversation_id,
        cookie=cookie,
        recovery_principal=recovery_principal,
        workspace=args.workspace,
    )
    _, after_payload = checked_request_json(
        f"{supabase_url}/rest/v1/runtime_jobs?{query}",
        headers=database_headers,
        phase="central_store",
        exit_code=4,
    )
    after = require_list(after_payload, "central_store")

    if authoritative.classification != "succeeded":
        raise SmokeFailure(
            f"authoritative_{authoritative.classification}",
            "command_status",
            exit_code=4,
        )
    if stream_failure is not None:
        raise stream_failure
    if stream_result.classification != "succeeded":
        raise SmokeFailure(
            f"stream_{stream_result.classification}",
            "chat_stream",
            exit_code=4,
        )
    if len(before) != 0 or len(after) != 0:
        raise SmokeFailure("central_job_row_observed", "central_store", exit_code=4)

    print(json.dumps({
        "authoritative_state": authoritative.state,
        "central_rows_after": len(after),
        "central_rows_before": len(before),
        "chat_status": chat_status,
        "received_completion": stream_result.terminal_seen,
    }, sort_keys=True))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--hub-env", required=True, type=pathlib.Path)
    parser.add_argument("--worker-env", required=True, type=pathlib.Path)
    parser.add_argument("--base-url", default="http://127.0.0.1:3001")
    parser.add_argument("--workspace", choices=("company", "personal"), default="company")
    parser.add_argument("--chat", action="store_true")
    parser.add_argument("--admin-env", type=pathlib.Path)
    parser.add_argument("--email")
    args = parser.parse_args()
    try:
        return run(args)
    except SmokeFailure as failure:
        print(json.dumps(failure.public_result(), sort_keys=True))
        return failure.exit_code
    except Exception:
        # Never include exception text here: env, auth, and response exceptions
        # can carry credentials or response bodies.
        failure = SmokeFailure("unexpected_error", "setup", exit_code=2)
        print(json.dumps(failure.public_result(), sort_keys=True))
        return failure.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
