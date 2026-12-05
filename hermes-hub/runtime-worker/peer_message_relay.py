"""Agent-to-agent messages across runtimes, with the Hub as the peer registry.

Upstream v0.21 ships `hermes peer dm`: find (or create) the target profile's
hidden canonical "Bot Chat" session and post the message as a chat turn. It is
a CLI client of the peer's stock api_server — there is no daemon and no
registry; every peer's URL and key live in the caller's config.yaml. In our
fleet the runtime containers cannot reach each other at all (per-employee
networks), but the host-side worker already holds every runtime's address and
API key (runtime-targets.json). So the worker is the peer:

  sidecar tool  --enqueue-->  agent_peer_messages (Supabase)  --claim-->  worker
  worker  --Bot Chat turn on the target runtime-->  reply  --> row.reply
  sidecar tool  --poll status-->  reply (or "pending" past its wait budget)

Delivery mirrors hermes_cli/subcommands/peer.py exactly — same session title,
same lookup query, same message prefix upstream's `message_agent` adds — so a
bot on the receiving side sees the message the way upstream designed it: in
its Bot Chat session, with the teammate roster in its prompt.

The relay runs on its own thread because a turn can legitimately take minutes;
the worker's main tick must not wait on it.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from profile_multiplex_sync import profile_scoped_api_key
from typing import Any, Callable, Protocol

BOT_CHAT_TITLE = "Bot Chat"
BOT_CHAT_SOURCE = "bot_peer_dm"
CLAIM_LEASE = timedelta(minutes=12)
CHAT_TIMEOUT_SECONDS = 600
SESSION_TIMEOUT_SECONDS = 30
POLL_INTERVAL_SECONDS = 5.0
PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
MAX_REPLY = 16_000


class RuntimeTargetLike(Protocol):
    runtime_id: str
    base_url: str
    api_key: str


class RuntimeLike(Protocol):
    runtime_ids: tuple[str, ...]
    targets: dict[str, Any]


class DeliveryError(RuntimeError):
    pass


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")


def peer_base_url(target: RuntimeTargetLike, profile: str | None) -> str:
    base = target.base_url.rstrip("/")
    if profile and profile != "default":
        if not PROFILE_RE.match(profile):
            raise DeliveryError("invalid_profile")
        return f"{base}/p/{urllib.parse.quote(profile, safe='')}"
    return base


def message_text(sender_slug: str, body: str, *, relayed: bool = False) -> str:
    """The prefix upstream's message_agent adds so the recipient knows who spoke.

    `relayed` adds the one line a Hub-relayed DM needs: the recipient's plain
    reply is what travels back, so it must answer here rather than open a
    second DM with upstream's `message_agent` (which would land in the
    sender's Bot Chat, invisible to the Hub relay).
    """
    handle = sender_slug if SLUG_RE.match(sender_slug or "") else "agent"
    text = f"Message from 🤖 {handle} (@{handle}): {body}"
    if relayed:
        text += (
            f"\n\n(Reply directly in this chat — your answer is relayed back to @{handle} automatically."
            " Do not use message_agent to answer this.)"
        )
    return text


class PeerHttp:
    """Minimal bearer JSON client against one runtime (injectable for tests)."""

    def __init__(self, opener: Callable[..., Any] = urllib.request.urlopen) -> None:
        self._open = opener

    def call(
        self,
        target: RuntimeTargetLike,
        method: str,
        url: str,
        payload: Any = None,
        *,
        timeout: float,
    ) -> tuple[int, Any]:
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        request = urllib.request.Request(
            url,
            data=data,
            method=method,
            headers={
                "Accept": "application/json",
                "Authorization": f"Bearer {target.api_key}",
                "Content-Type": "application/json",
            },
        )
        try:
            with self._open(request, timeout=timeout) as response:
                raw = response.read()
                status = getattr(response, "status", 200)
        except urllib.error.HTTPError as error:
            raw = error.read()
            status = error.code
        try:
            body = json.loads(raw.decode("utf-8")) if raw else None
        except (ValueError, UnicodeDecodeError):
            body = None
        return status, body


def find_bot_chat(http: PeerHttp, target: RuntimeTargetLike, base: str) -> str | None:
    query = urllib.parse.urlencode({"limit": "200", "title": BOT_CHAT_TITLE, "include_hidden": "1"})
    status, body = http.call(target, "GET", f"{base}/api/sessions?{query}", timeout=SESSION_TIMEOUT_SECONDS)
    if status != 200 or not isinstance(body, dict):
        raise DeliveryError(f"session_list_{status}")
    sessions = body.get("sessions") if isinstance(body.get("sessions"), list) else body.get("data")
    for session in sessions or []:
        if isinstance(session, dict) and session.get("title") == BOT_CHAT_TITLE and isinstance(session.get("id"), str):
            return session["id"]
    return None


def create_bot_chat(http: PeerHttp, target: RuntimeTargetLike, base: str) -> str:
    status, body = http.call(
        target, "POST", f"{base}/api/sessions",
        {"title": BOT_CHAT_TITLE, "source": BOT_CHAT_SOURCE},
        timeout=SESSION_TIMEOUT_SECONDS,
    )
    if status not in (200, 201) or not isinstance(body, dict):
        raise DeliveryError(f"session_create_{status}")
    session = body.get("session") if isinstance(body.get("session"), dict) else body
    session_id = session.get("id") if isinstance(session, dict) else None
    if not isinstance(session_id, str) or not session_id:
        raise DeliveryError("session_create_no_id")
    # Upstream keeps the canonical chat out of the visible list; mirror that.
    http.call(target, "PATCH", f"{base}/api/sessions/{urllib.parse.quote(session_id, safe='')}", {"hidden": True}, timeout=SESSION_TIMEOUT_SECONDS)
    return session_id


class _ProfileTarget:
    """A target view whose bearer is the profile's derived key (multiplexing gateways)."""

    def __init__(self, target: RuntimeTargetLike, profile: str) -> None:
        self.runtime_id = target.runtime_id
        self.base_url = target.base_url
        self.api_key = profile_scoped_api_key(target.api_key, profile)


def deliver(http: PeerHttp, target: RuntimeTargetLike, profile: str | None, sender_slug: str, body: str) -> tuple[str, str]:
    """Post one Bot Chat turn on the target profile; returns (session_id, reply)."""
    base = peer_base_url(target, profile)
    if profile and profile != "default":
        # A multiplexing gateway rejects the runtime key on a profile prefix.
        target = _ProfileTarget(target, profile)
    session_id = find_bot_chat(http, target, base) or create_bot_chat(http, target, base)
    status, result = http.call(
        target, "POST", f"{base}/api/sessions/{urllib.parse.quote(session_id, safe='')}/chat",
        {"message": message_text(sender_slug, body, relayed=True)},
        timeout=CHAT_TIMEOUT_SECONDS,
    )
    if status != 200 or not isinstance(result, dict):
        raise DeliveryError(f"chat_{status}")
    message = result.get("message") if isinstance(result.get("message"), dict) else {}
    content = message.get("content")
    if isinstance(content, list):
        content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
    if not isinstance(content, str):
        content = ""
    return session_id, content.strip()[:MAX_REPLY]


LOCAL_DM_ARGV = ("hermes", "-p", "{profile}", "chat", "--in", "~", "-c", BOT_CHAT_TITLE, "--create-if-missing", "-Q", "--query-file", "-")


def deliver_local(
    runner: Callable[..., Any],
    container_ref: str,
    profile: str,
    sender_slug: str,
    body: str,
    *,
    docker_bin: str = "docker",
) -> tuple[str, str]:
    """Post one Bot Chat turn on a named profile *inside* its container.

    This is upstream's own local-teammate transport (tools/bot_mode_dm.py):
    `hermes -p <profile> chat --in ~ -c "Bot Chat" --create-if-missing -Q`
    with the message on stdin. It reaches a profile without the api_server's
    `/p/<profile>/` prefix, which our gateways do not serve (profile
    multiplexing is off: it would need per-profile API keys and secret
    scopes). The reply is what quiet mode prints.
    """
    if not PROFILE_RE.match(profile or "") or profile == "default":
        raise DeliveryError("invalid_profile")
    argv = [docker_bin, "exec", "-i", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data", container_ref]
    argv += [part.replace("{profile}", profile) for part in LOCAL_DM_ARGV]
    completed = runner(
        argv,
        input=message_text(sender_slug, body, relayed=True),
        capture_output=True,
        text=True,
        timeout=CHAT_TIMEOUT_SECONDS,
        check=False,
    )
    if completed.returncode != 0:
        raise DeliveryError(f"local_chat_exit_{completed.returncode}:{(completed.stderr or '')[-160:].strip()}")
    # Quiet mode still prints CLI banners (e.g. the tirith scanner notice)
    # ahead of the reply; keep only the agent's words.
    lines = [line for line in (completed.stdout or "").splitlines() if not line.lstrip().startswith("⚠")]
    reply = "\n".join(lines).strip()
    return f"local:{profile}:{BOT_CHAT_TITLE}", reply[:MAX_REPLY]


class PeerMessageRelay:
    def __init__(
        self,
        runtime: RuntimeLike,
        bridge: Any,
        *,
        http: PeerHttp | None = None,
        runner: Callable[..., Any] = subprocess.run,
        clock: Callable[[], datetime] = _now,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.runtime = runtime
        self.bridge = bridge
        self.http = http or PeerHttp()
        self._run = runner
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self._clock = clock
        self._sleep = sleep
        self._stop = threading.Event()

    # -- queue -----------------------------------------------------------
    def claim(self) -> dict[str, Any] | None:
        """Claim one queued message addressed to a runtime this worker serves."""
        if not self.runtime.runtime_ids:
            return None
        rows = self.bridge.rest(
            "agent_peer_messages",
            query=[
                ("select", "id,target_runtime_id,target_profile,sender_slug,body"),
                ("status", "eq.queued"),
                ("target_runtime_id", f"in.({','.join(self.runtime.runtime_ids)})"),
                ("order", "created_at.asc"),
                ("limit", "1"),
            ],
        )
        if not rows:
            return None
        row = rows[0]
        timestamp = self._clock()
        claimed = self.bridge.rest(
            "agent_peer_messages",
            method="PATCH",
            query=[("id", f"eq.{row['id']}"), ("status", "eq.queued"), ("claimed_by", "is.null")],
            payload={
                "status": "running",
                "claimed_by": getattr(self.bridge, "user_id", None),
                "claimed_at": _iso(timestamp),
                "started_at": _iso(timestamp),
                "lease_expires_at": _iso(timestamp + CLAIM_LEASE),
                "updated_at": _iso(timestamp),
            },
            prefer="return=representation",
        )
        return claimed[0] if claimed else None

    def finish(self, message_id: str, *, reply: str | None, session_id: str | None, error: str | None) -> None:
        timestamp = self._clock()
        self.bridge.rest(
            "agent_peer_messages",
            method="PATCH",
            query=[("id", f"eq.{message_id}")],
            payload={
                "status": "failed" if error else "succeeded",
                "reply": reply,
                "session_id": session_id,
                "error_message": (error or "")[:500] or None,
                "completed_at": _iso(timestamp),
                "updated_at": _iso(timestamp),
            },
        )

    # -- delivery --------------------------------------------------------
    def process_one(self) -> bool:
        row = self.claim()
        if not row:
            return False
        message_id = str(row["id"])
        target = self.runtime.targets.get(str(row.get("target_runtime_id")))
        if target is None:
            self.finish(message_id, reply=None, session_id=None, error="target_runtime_unavailable")
            return True
        profile = str(row.get("target_profile") or "default")
        container = getattr(target, "container_ref", None)
        try:
            if profile != "default" and container:
                # Named profile: upstream's local-teammate path, inside the container.
                session_id, reply = deliver_local(
                    self._run, container, profile, str(row.get("sender_slug") or ""), str(row.get("body") or ""),
                    docker_bin=self.docker_bin,
                )
            else:
                # Default profile (the runtime's own agent) — or a container-less
                # (multiplexed, remote) target: its api_server, like `hermes peer dm`.
                session_id, reply = deliver(
                    self.http, target, None if profile == "default" else profile,
                    str(row.get("sender_slug") or ""), str(row.get("body") or ""),
                )
        except Exception as error:  # noqa: BLE001 - the row records the failure
            self.finish(message_id, reply=None, session_id=None, error=f"{type(error).__name__}: {error}"[:500])
            print(f"peer_message_failed id={message_id[:8]} type={type(error).__name__}", flush=True)
            return True
        self.finish(message_id, reply=reply, session_id=session_id, error=None)
        print(f"peer_message_delivered id={message_id[:8]} profile={row.get('target_profile') or 'default'}", flush=True)
        return True

    # -- thread ----------------------------------------------------------
    def start(self) -> threading.Thread:
        thread = threading.Thread(target=self._loop, name="peer-message-relay", daemon=True)
        thread.start()
        return thread

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                busy = self.process_one()
            except Exception as error:  # noqa: BLE001 - the relay must outlive any single failure
                print(f"peer_message_relay_error type={type(error).__name__}", flush=True)
                busy = False
            if not busy:
                self._sleep(POLL_INTERVAL_SECONDS)
