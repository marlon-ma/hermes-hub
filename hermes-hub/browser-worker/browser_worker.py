#!/usr/bin/env python3
"""Fail-closed Steel session orchestrator with a per-session CONNECT allowlist proxy."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import select
import socket
import socketserver
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from pursuit_runtime import run_pursuit, check_policy
from browser_actions import execute_page_action
from browser_observation import BrowserObservation, ObservationError


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


_UPLOAD_MIME_TYPES = {
    "pdf": "application/pdf",
    "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "txt": "text/plain",
    "md": "text/markdown",
    "rtf": "application/rtf",
}


def _guess_mime(filename: str) -> str:
    """Content type for an uploaded attachment, by extension.

    Some ATS forms reject a file whose type they cannot read, so guessing
    beats sending everything as application/octet-stream.
    """
    extension = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    return _UPLOAD_MIME_TYPES.get(extension, "application/octet-stream")


def domain_allowed(host: str, rules: list[str]) -> bool:
    domain = host.strip().lower().rstrip(".")
    for raw_rule in rules:
        rule = raw_rule.strip().lower().rstrip(".")
        if rule == "*":
            # Full-trust mode: the owner watches the visible browser; the
            # session may reach any domain.
            return True
        if rule.startswith("*."):
            suffix = rule[2:]
            if domain != suffix and domain.endswith(f".{suffix}"):
                return True
        elif domain == rule:
            return True
    return False


class PolicyStore:
    def __init__(self, secret: str) -> None:
        if len(secret) < 32:
            raise ValueError("BROWSER_PROXY_SECRET must contain at least 32 characters")
        self._secret = secret.encode()
        self._rules: dict[str, list[str]] = {}
        self._connections: dict[str, set[socket.socket]] = {}
        self._lock = threading.Lock()

    def token(self, session_id: str) -> str:
        return hmac.new(self._secret, session_id.encode(), hashlib.sha256).hexdigest()

    def register(self, session_id: str, rules: list[str]) -> str:
        with self._lock:
            self._rules[session_id] = list(rules)
        return self.token(session_id)

    def unregister(self, session_id: str) -> None:
        with self._lock:
            self._rules.pop(session_id, None)
            connections = list(self._connections.pop(session_id, set()))
        for connection in connections:
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                connection.close()
            except OSError:
                pass

    def attach(self, session_id: str, *connections: socket.socket) -> None:
        with self._lock:
            self._connections.setdefault(session_id, set()).update(connections)

    def detach(self, session_id: str, *connections: socket.socket) -> None:
        with self._lock:
            active = self._connections.get(session_id)
            if active is None:
                return
            active.difference_update(connections)
            if not active:
                self._connections.pop(session_id, None)

    def authorize(self, session_id: str, token: str, host: str) -> bool:
        if not hmac.compare_digest(self.token(session_id), token):
            return False
        with self._lock:
            rules = self._rules.get(session_id, [])
        return domain_allowed(host, rules)


class AllowlistProxyHandler(socketserver.StreamRequestHandler):
    timeout = 20

    def handle(self) -> None:
        request_line = self.rfile.readline(8192).decode("latin-1", "replace").strip()
        if not request_line:
            return
        headers: dict[str, str] = {}
        while True:
            line = self.rfile.readline(8192)
            if line in (b"\r\n", b"\n", b""):
                break
            name, _, value = line.decode("latin-1", "replace").partition(":")
            headers[name.strip().lower()] = value.strip()

        method, target, _ = request_line.split(" ", 2)
        auth = headers.get("proxy-authorization", "")
        session_id, token = self._credentials(auth)
        host, port = self._target(method, target, headers)
        store: PolicyStore = self.server.policy_store  # type: ignore[attr-defined]
        if not session_id or not token or not host or not store.authorize(session_id, token, host):
            self.wfile.write(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n")
            return

        try:
            upstream = socket.create_connection((host, port), timeout=self.timeout)
        except OSError:
            self.wfile.write(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
            return
        with upstream:
            store.attach(session_id, self.connection, upstream)
            try:
                if method.upper() == "CONNECT":
                    self.wfile.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                else:
                    path = urllib.parse.urlsplit(target).path or "/"
                    query = urllib.parse.urlsplit(target).query
                    if query:
                        path += "?" + query
                    filtered = [f"{key}: {value}" for key, value in headers.items() if key not in {"proxy-authorization", "proxy-connection"}]
                    upstream.sendall(f"{method} {path} HTTP/1.1\r\n".encode() + "\r\n".join(filtered).encode() + b"\r\n\r\n")
                self._relay(self.connection, upstream)
            finally:
                store.detach(session_id, self.connection, upstream)

    @staticmethod
    def _credentials(value: str) -> tuple[str, str]:
        if not value.lower().startswith("basic "):
            return "", ""
        try:
            decoded = base64.b64decode(value.split(" ", 1)[1]).decode()
            return tuple(decoded.split(":", 1))  # type: ignore[return-value]
        except (ValueError, UnicodeDecodeError):
            return "", ""

    @staticmethod
    def _target(method: str, target: str, headers: dict[str, str]) -> tuple[str, int]:
        if method.upper() == "CONNECT":
            host, _, raw_port = target.rpartition(":")
            return (host or target, int(raw_port) if raw_port.isdigit() else 443)
        parsed = urllib.parse.urlsplit(target)
        host = parsed.hostname or headers.get("host", "").split(":", 1)[0]
        return host, parsed.port or (443 if parsed.scheme == "https" else 80)

    @staticmethod
    def _relay(client: socket.socket, upstream: socket.socket) -> None:
        sockets = [client, upstream]
        try:
            while True:
                ready, _, _ = select.select(sockets, [], [], 30)
                if not ready:
                    return
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    (upstream if source is client else client).sendall(data)
        except (OSError, ValueError):
            return


class ThreadingProxy(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, address: tuple[str, int], policy_store: PolicyStore) -> None:
        self.policy_store = policy_store
        super().__init__(address, AllowlistProxyHandler)


@dataclass(frozen=True)
class Config:
    supabase_url: str
    supabase_key: str
    supabase_email: str | None
    supabase_password: str | None
    steel_url: str
    steel_cdp_url: str
    proxy_url: str
    proxy_secret: str
    public_view_base_url: str | None
    poll_seconds: float
    idle_timeout_seconds: float

    @classmethod
    def from_env(cls) -> "Config":
        return cls(
            supabase_url=os.environ["SUPABASE_URL"].rstrip("/"),
            supabase_key=os.getenv("SUPABASE_SECRET_KEY") or os.environ["SUPABASE_PUBLISHABLE_KEY"],
            supabase_email=os.getenv("SUPABASE_EMAIL", "").strip() or None,
            supabase_password=os.getenv("SUPABASE_PASSWORD") or None,
            steel_url=os.getenv("STEEL_BASE_URL", "http://steel:3000").rstrip("/"),
            steel_cdp_url=os.getenv("STEEL_CDP_URL", "http://steel:9223").rstrip("/"),
            proxy_url=os.getenv("BROWSER_PROXY_URL", "http://browser-worker:8899"),
            proxy_secret=os.environ["BROWSER_PROXY_SECRET"],
            public_view_base_url=os.getenv("BROWSER_PUBLIC_VIEW_BASE_URL", "").strip().rstrip("/") or None,
            poll_seconds=float(os.getenv("POLL_INTERVAL_SECONDS", "1.5")),
            idle_timeout_seconds=float(os.getenv("BROWSER_IDLE_TIMEOUT_SECONDS", "600")),
        )


class ActionError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class BrowserWorker:
    def __init__(self, config: Config, policies: PolicyStore) -> None:
        self.config = config
        self.policies = policies
        self._access_token: str | None = None
        self._access_token_expires_at = 0.0
        self._connections: dict[tuple, dict[str, Any]] = {}
        self._page_targets: dict[tuple, str] = {}
        self._provider_bindings: dict[str, tuple] = {}

    def request(self, method: str, url: str, body: Any | None = None, *, supabase: bool = False) -> Any:
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json"}
        if supabase:
            headers.update(self._supabase_headers())
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=30) as response:
            raw = response.read()
            return json.loads(raw) if raw else None

    def rest(self, method: str, path: str, body: Any | None = None, prefer: str | None = None) -> Any:
        try:
            return self._rest_once(method, path, body, prefer)
        except urllib.error.HTTPError as error:
            if error.code != 401 or not self.config.supabase_email:
                raise
            self._authenticate(force=True)
            return self._rest_once(method, path, body, prefer)

    def _rest_once(self, method: str, path: str, body: Any | None = None, prefer: str | None = None) -> Any:
        url = f"{self.config.supabase_url}/rest/v1/{path}"
        data = None if body is None else json.dumps(body).encode()
        headers = {
            "Content-Type": "application/json",
            **self._supabase_headers(),
        }
        if prefer:
            headers["Prefer"] = prefer
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=30) as response:
            raw = response.read()
            return json.loads(raw) if raw else None

    def _supabase_headers(self) -> dict[str, str]:
        headers = {"apikey": self.config.supabase_key}
        if self.config.supabase_email:
            headers["Authorization"] = f"Bearer {self._authenticate()}"
        # Supabase's sb_secret_* keys are opaque API keys, not JWTs. Legacy
        # service-role JWTs still require the Authorization header.
        elif not self.config.supabase_key.startswith("sb_secret_"):
            headers["Authorization"] = f"Bearer {self.config.supabase_key}"
        return headers

    def _authenticate(self, *, force: bool = False) -> str:
        if not force and self._access_token and time.time() < self._access_token_expires_at:
            return self._access_token
        if not self.config.supabase_email or not self.config.supabase_password:
            raise RuntimeError("SUPABASE_EMAIL and SUPABASE_PASSWORD are required for scoped worker auth.")
        payload = json.dumps({"email": self.config.supabase_email, "password": self.config.supabase_password}).encode()
        request = urllib.request.Request(
            f"{self.config.supabase_url}/auth/v1/token?grant_type=password",
            data=payload,
            headers={"apikey": self.config.supabase_key, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.loads(response.read())
        self._access_token = result["access_token"]
        self._access_token_expires_at = time.time() + max(30, int(result.get("expires_in", 3600)) - 60)
        return self._access_token

    def tick(self) -> None:
        self._process_approval_queue()
        active = self.rest(
            "GET", "browser_sessions?provider=eq.steel&status=in.(running,paused,takeover,starting)&select=*&limit=50"
        ) or []
        # Steel self-hosted runs a single browser instance per container: a new
        # session would end the current one's Chrome. Execute actions for the
        # running session first, then start new sessions only when nothing is
        # active (idle releases free the slot).
        self._execute_actions()
        if not any(session["status"] in {"starting", "running", "paused", "takeover"} for session in active):
            queued = self.rest(
                "GET", "browser_sessions?provider=eq.steel&status=eq.queued&select=*&order=created_at.asc&limit=1"
            ) or []
            for session in queued:
                self._start(session)
        for session in active:
            self._control(session)

    def _process_approval_queue(self) -> None:
        sessions = self.rest("GET", "browser_sessions?status=eq.awaiting_approval&select=id,approval_id,owner_user_id,organization_id,expires_at") or []
        for session in sessions:
            approval = (self.rest("GET", f"approvals?id=eq.{session['approval_id']}&select=status,expires_at&limit=1") or [None])[0]
            if not approval:
                self._fail(session, "approval_missing", "The one-time approval could not be found.")
            elif approval["status"] == "approved":
                self._patch_session(session["id"], {"status": "queued"})
                self._event(session, "approved", "One-time browser approval granted.")
            elif approval["status"] in {"denied", "expired"} or approval["expires_at"] <= utc_now().isoformat():
                self._patch_session(session["id"], {"status": "cancelled", "completed_at": utc_now().isoformat()})
                self._event(session, "denied", "Browser action denied or expired.")

    def _start(self, session: dict[str, Any]) -> None:
        claimed = self.rest(
            "PATCH",
            f"browser_sessions?id=eq.{session['id']}&status=eq.queued",
            {"status": "starting", "updated_at": utc_now().isoformat()},
            "return=representation",
        ) or []
        if not claimed:
            return
        try:
            rules = self._active_rules(session)
            token = self.policies.register(session["id"], rules)
            proxy = urllib.parse.urlsplit(self.config.proxy_url)
            proxy_url = f"{proxy.scheme}://{session['id']}:{token}@{proxy.netloc}"
            payload: dict[str, Any] = {
                "sessionId": session["id"],
                "proxyUrl": proxy_url,
                "persist": session["execution_mode"] == "persistent_profile",
                "userDataDir": f"/tmp/hermes-browser-sessions/{session['id']}",
                "blockAds": True,
                "dimensions": {"width": 1440, "height": 900},
                "extra": {"browserSessionId": session["id"], "ownerUserId": session["owner_user_id"]},
            }
            if session.get("browser_profile_id"):
                payload["userDataDir"] = f"/data/profiles/{session['browser_profile_id']}"
            steel = self.request("POST", f"{self.config.steel_url}/v1/sessions", payload)
            self._patch_session(session["id"], {
                "status": "running",
                "provider_session_id": steel["id"],
                "live_view_reference": self._public_live_view(steel),
                "started_at": utc_now().isoformat(),
                "last_action_at": utc_now().isoformat(),
                "updated_at": utc_now().isoformat(),
            })
            self._event(session, "started", "Isolated browser session started behind the domain allowlist proxy.")
        except Exception as error:  # noqa: BLE001 - worker converts provider errors to safe codes
            self.policies.unregister(session["id"])
            self._fail(session, "provider_start_failed", str(error)[:900])

    def _public_live_view(self, steel: dict[str, Any]) -> str | None:
        if not self.config.public_view_base_url:
            return None
        candidate = steel.get("debugUrl") or steel.get("sessionViewerUrl")
        if not isinstance(candidate, str) or not candidate:
            return None
        parsed = urllib.parse.urlsplit(candidate)
        suffix = urllib.parse.urlunsplit(("", "", parsed.path or "/", parsed.query, parsed.fragment))
        return urllib.parse.urljoin(f"{self.config.public_view_base_url}/", suffix.lstrip("/"))

    def _control(self, session: dict[str, Any]) -> None:
        if session["expires_at"] <= utc_now().isoformat():
            self._release(session, "completed")
            return
        if session["status"] == "running" and session.get("last_action_at"):
            last_action = parse_iso(session["last_action_at"])
            if last_action is not None:
                idle_seconds = (utc_now() - last_action).total_seconds()
                if idle_seconds > self.config.idle_timeout_seconds:
                    self._event(session, "idle_timeout", "Browser session released after inactivity.")
                    self._release(session, "completed")
                    return
        if session["status"] == "starting" and not session.get("provider_session_id"):
            self.policies.unregister(session["id"])
            self._patch_session(session["id"], {"status": "queued", "updated_at": utc_now().isoformat()})
            self._event(session, "resumed", "Interrupted browser launch returned to the secure queue.")
            return
        desired = session["desired_state"]
        if desired == "cancelled":
            self._release(session, "cancelled")
            return
        if desired == "paused":
            # Removing the session from the proxy policy map freezes all browser
            # egress immediately; the proxy fails closed for existing/new sockets.
            self.policies.unregister(session["id"])
        else:
            try:
                # Re-read the policy on every control cycle. This both rehydrates
                # state after a worker restart and applies allowlist changes live.
                self.policies.register(session["id"], self._active_rules(session))
            except RuntimeError as error:
                self._release(session, "failed", error_code="policy_revoked", error_message=str(error))
                return
        if desired in {"paused", "takeover", "running"} and desired != session["status"]:
            self._patch_session(session["id"], {"status": desired, "updated_at": utc_now().isoformat()})
            self._event(session, "resumed" if desired == "running" else desired, f"Browser session moved to {desired}.")

    def _active_rules(self, session: dict[str, Any]) -> list[str]:
        rows = self.rest(
            "GET",
            f"agent_browser_policies?installation_id=eq.{session['installation_id']}&select=allowed_domains,enabled&limit=1",
        ) or []
        if not rows or not rows[0]["enabled"]:
            raise RuntimeError("Browser policy is disabled.")
        rules = rows[0].get("allowed_domains") or []
        if not rules:
            raise RuntimeError("Browser policy has no allowed domains.")
        return rules

    def _release(
        self,
        session: dict[str, Any],
        final_status: str,
        *,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> None:
        self.close_connections(session["id"])
        provider_id = session.get("provider_session_id")
        self._provider_bindings.pop(provider_id, None)
        if provider_id:
            try:
                self.request("POST", f"{self.config.steel_url}/v1/sessions/{provider_id}/release", {})
            except (urllib.error.URLError, KeyError):
                pass
        self.policies.unregister(session["id"])
        values = {"status": final_status, "completed_at": utc_now().isoformat(), "updated_at": utc_now().isoformat()}
        if error_code:
            values.update({"error_code": error_code, "error_message": (error_message or error_code)[:1000]})
        self._patch_session(session["id"], values)
        self._event(session, final_status, f"Browser session {final_status}.")

    def _patch_session(self, session_id: str, values: dict[str, Any]) -> None:
        self.rest("PATCH", f"browser_sessions?id=eq.{session_id}", values)

    def _event(self, session: dict[str, Any], event_type: str, summary: str) -> None:
        self.rest("POST", "browser_session_events", {
            "organization_id": session["organization_id"],
            "browser_session_id": session["id"],
            "owner_user_id": session["owner_user_id"],
            "event_type": event_type,
            "domain": session.get("requested_domain"),
            "summary": summary[:500],
        })

    # ------------------------------------------------------------------
    # Action execution (agent-driven browser control)
    # ------------------------------------------------------------------

    def _execute_actions(self) -> None:
        actions = self.rest(
            "GET", "browser_actions?provider=eq.steel&status=eq.pending&select=*&order=created_at.asc&limit=5"
        ) or []
        for action in actions:
            self._execute_action(action)

    def _execute_action(self, action: dict[str, Any]) -> None:
        claimed = self.rest(
            "PATCH",
            f"browser_actions?id=eq.{action['id']}&status=eq.pending",
            {
                "status": "running",
                "started_at": utc_now().isoformat(),
                "updated_at": utc_now().isoformat(),
            },
            "return=representation",
        ) or []
        if not claimed:
            return
        session = (self.rest(
            "GET",
            f"browser_sessions?id=eq.{action['browser_session_id']}&select=*&limit=1",
        ) or [None])[0]
        if not session:
            self._fail_action(action, "session_not_found", "The browser session could not be found.")
            return
        if any(session.get(field) != action.get(field) for field in ("owner_user_id", "installation_id", "organization_id")):
            self._fail_action(action, "session_owner_mismatch", "The action does not belong to this session.")
            return
        if session["expires_at"] <= utc_now().isoformat():
            self._fail_action(action, "session_expired", "The browser session has expired.")
            return
        if session["status"] != "running" or session.get("desired_state", "running") != "running":
            self._fail_action(action, "session_not_running", "The browser session is not running.")
            self._event(session, "action_failed", f"{action['action']} failed: session not running.")
            return
        try:
            result = self._dispatch(session, action)
        except (ActionError, ObservationError) as error:
            self._fail_action(action, error.code, error.message, getattr(error, "observation", None))
            self._event(session, "action_failed", f"{action['action']} failed: {error.code}.")
            return
        except Exception as error:  # noqa: BLE001 - provider/engine errors become safe action errors
            self._fail_action(action, "execution_failed", "The browser action failed. Observe the page before deciding whether to retry.")
            self._event(session, "action_failed", f"{action['action']} failed: execution_failed.")
            return
        self._patch_action(action, {
            "status": "succeeded",
            "result": result,
            "completed_at": utc_now().isoformat(),
            "updated_at": utc_now().isoformat(),
        })
        self._patch_session(session["id"], {
            "last_action_at": utc_now().isoformat(),
            "updated_at": utc_now().isoformat(),
        })
        self._event(session, "action_succeeded", f"{action['action']} succeeded.")

    def _fail_action(self, action: dict[str, Any], code: str, message: str, observation: dict | None = None) -> None:
        self._patch_action(action, {
            "status": "failed",
            "error_code": code,
            "error_message": message[:1000],
            "result": {"observation": observation} if observation else {},
            "completed_at": utc_now().isoformat(),
            "updated_at": utc_now().isoformat(),
        })

    def _patch_action(self, action: dict[str, Any], values: dict[str, Any]) -> None:
        self.rest("PATCH", f"browser_actions?id=eq.{action['id']}", values)

    def _cdp_websocket_url(self) -> str:
        """Resolve the live Chrome instance's browser-level CDP websocket."""
        last_error: Exception | None = None
        for _ in range(5):
            try:
                with urllib.request.urlopen(
                    f"{self.config.steel_cdp_url}/json/version", timeout=10
                ) as response:
                    info = json.loads(response.read())
                browser_id = info["webSocketDebuggerUrl"].rsplit("/", 1)[-1]
                host = urllib.parse.urlsplit(self.config.steel_cdp_url).netloc
                return f"ws://{host}/devtools/browser/{browser_id}"
            except (urllib.error.URLError, urllib.error.HTTPError, KeyError, json.JSONDecodeError) as error:
                last_error = error
                time.sleep(2)
        raise ActionError("cdp_unavailable", f"Steel CDP is not reachable: {last_error}")

    @staticmethod
    def _connection_key(session: dict[str, Any]) -> tuple:
        return tuple(session.get(key) for key in ("id", "provider_session_id", "owner_user_id", "installation_id", "organization_id"))

    def close_connections(self, session_id: str | None = None) -> None:
        for key, connection in list(self._connections.items()):
            if session_id is not None and key[0] != session_id:
                continue
            self._connections.pop(key, None)
            try:
                connection["browser"].close()  # Disconnect only; Steel owns Chrome.
            except Exception:
                pass
            try:
                connection["playwright"].stop()
            except Exception:
                pass
        if session_id is not None:
            for key in list(self._page_targets):
                if key[0] == session_id:
                    self._page_targets.pop(key, None)

    @staticmethod
    def _target_id(context: Any, page: Any) -> str:
        cdp = context.new_cdp_session(page)
        try:
            return cdp.send("Target.getTargetInfo")["targetInfo"]["targetId"]
        finally:
            cdp.detach()

    def _page_for(self, session: dict[str, Any]) -> Any:
        key = self._connection_key(session)
        provider_id = session.get('provider_session_id')
        bound = self._provider_bindings.get(provider_id)
        if bound is not None and bound != key:
            raise ActionError('provider_session_mismatch', 'This provider browser is already bound to a different session identity.')
        cached = self._connections.get(key)
        if cached:
            if cached["browser"].is_connected() and not cached["page"].is_closed():
                return cached["page"]
            # Preserve the CDP page target on reconnect; never pick another tab.
            target = self._page_targets.get(key)
            self.close_connections(session["id"])
            if target:
                self._page_targets[key] = target
        if not session.get("provider_session_id"):
            raise ActionError("provider_session_missing", "The browser session has not started.")
        provider = self.request("GET", f"{self.config.steel_url}/v1/sessions/{session['provider_session_id']}")
        if not isinstance(provider, dict) or provider.get("id") != session["provider_session_id"] or str(provider.get("status", "live")).lower() in {"released", "failed", "completed", "expired"}:
            raise ActionError("provider_session_mismatch", "The provider no longer owns this browser session.")
        extra = provider.get('extra') or {}
        if isinstance(extra, dict) and any(extra.get(name) is not None and extra[name] != expected for name, expected in [('ownerUserId', session['owner_user_id']), ('browserSessionId', session['id'])]):
            raise ActionError('provider_session_mismatch', 'The provider returned a different browser owner.')
        # Single Steel instance: discard old ownership before attaching a new one.
        for other_key in list(self._connections):
            if other_key != key:
                self.close_connections(other_key[0])
        from playwright.sync_api import sync_playwright
        playwright = sync_playwright().start()
        browser = None
        try:
            browser = playwright.chromium.connect_over_cdp(self._cdp_websocket_url(), timeout=10000)
            contexts = browser.contexts
            if len(contexts) != 1:
                raise ActionError("ambiguous_browser_context", "Cannot identify this session's browser context.")
            context = contexts[0]
            pages = [page for page in context.pages if not page.is_closed()]
            target = self._page_targets.get(key)
            if target:
                pages = [page for page in pages if self._target_id(context, page) == target]
            if not pages and not target:
                pages = [context.new_page()]
            if len(pages) != 1:
                raise ActionError("session_page_unavailable", "The original session tab is closed or ambiguous; request a new session.")
            page = pages[0]
            self._page_targets[key] = self._target_id(context, page)
            self._provider_bindings[provider_id] = key
            self._connections[key] = {"playwright": playwright, "browser": browser, "page": page, "observation": BrowserObservation(page)}
            return page
        except Exception:
            if browser:
                browser.close()
            playwright.stop()
            raise

    def _dispatch(self, session: dict[str, Any], action: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        page = self._page_for(session)
        connected = time.monotonic()
        # Connecting can take seconds. Re-read intent after it and before any
        # page mutation so a Take over/Stop during connection is respected.
        current = (self.rest('GET', f"browser_sessions?id=eq.{session['id']}&select=*&limit=1") or [None])[0]
        if not current or current.get('status') != 'running' or current.get('desired_state') != 'running':
            raise ActionError('session_not_running', 'The browser session is paused, stopping or under human control.')
        if self._connection_key(current) != self._connection_key(session):
            self.close_connections(session['id'])
            raise ActionError('session_owner_mismatch', 'The browser session identity changed before execution.')
        if current['expires_at'] <= utc_now().isoformat():
            raise ActionError('session_expired', 'The browser session has expired.')
        if action['action'] == 'pursue':
            def guard():
                latest = (self.rest('GET', f"browser_sessions?id=eq.{session['id']}&select=*&limit=1") or [None])[0]
                if not latest or latest.get('status') != 'running' or latest.get('desired_state') != 'running':
                    raise ObservationError('session_not_running', 'The session was paused or taken over.')
                check_policy(self, latest, page.url)

            def dispatch_step(step):
                try:
                    return self._dispatch(session, step)
                except ActionError as error:
                    if error.code == 'stale_observation':
                        raise ObservationError(error.code, error.message) from error
                    raise

            return run_pursuit(action.get('args') or {}, dispatch=dispatch_step, guard=guard)
        observation = self._connections[self._connection_key(session)]["observation"]
        result = execute_page_action(page, observation, action["action"], action.get("args") or {})
        completed = time.monotonic()
        result["timings_ms"] = {"connection": round((connected-started)*1000, 2), "action": round((completed-connected)*1000, 2), "total": round((completed-started)*1000, 2), "clock": "worker_monotonic"}
        return result

    def _fail(self, session: dict[str, Any], code: str, message: str) -> None:
        if session.get("provider_session_id"):
            self._release(session, "failed", error_code=code, error_message=message)
        else:
            self.policies.unregister(session["id"])
            self._patch_session(session["id"], {"status": "failed", "error_code": code, "error_message": message[:1000], "completed_at": utc_now().isoformat()})
            self._event(session, "failed", f"Browser session failed: {code}.")


def main() -> None:
    config = Config.from_env()
    policies = PolicyStore(config.proxy_secret)
    proxy = ThreadingProxy(("0.0.0.0", 8899), policies)
    threading.Thread(target=proxy.serve_forever, name="allowlist-proxy", daemon=True).start()
    worker = BrowserWorker(config, policies)
    while True:
        try:
            worker.tick()
        except Exception as error:  # noqa: BLE001
            print(json.dumps({"level": "error", "event": "worker_tick_failed", "detail": str(error)[:500]}), flush=True)
        time.sleep(config.poll_seconds)


if __name__ == "__main__":
    main()
