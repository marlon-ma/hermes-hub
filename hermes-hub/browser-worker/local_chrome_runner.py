#!/usr/bin/env python3
"""Drive the owner's own Chrome from the Hermes browser queue.

The owner's product direction (2026-08-08): agents use the owner's real Chrome
— logins, cookies, and the visible browser window are the owner's own, and the
owner watches the agent work. This runner is the local half of that: it polls
Supabase for browser sessions and actions where `provider = 'agent_browser'`,
ensures Chrome is exposing its CDP port, and executes actions over CDP with
Playwright. The droplet's browser-worker only claims `provider = 'steel'`
sessions, so the two runners never fight.

Run it on the owner's machine (macOS):

    pip install --user playwright
    SUPABASE_URL=... SUPABASE_PUBLISHABLE_KEY=... \
    SUPABASE_EMAIL=... SUPABASE_PASSWORD=... \
    python3 local_chrome_runner.py

If Chrome is already running, quit it once so the debug flag applies on next
launch; the runner starts Chrome with `--remote-debugging-port=9222` otherwise.

Modern Chrome refuses remote debugging on the default user-data-dir, so on
macOS the runner drives a *mirror* of the owner's Chrome profile (created from
the real profile with caches excluded — logins and cookies carry over). The
owner watches that Chrome window.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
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


class ActionError(ObservationError):
    pass


@dataclass(frozen=True)
class Config:
    supabase_url: str
    supabase_key: str
    supabase_email: str | None
    supabase_password: str | None
    poll_seconds: float
    idle_timeout_seconds: float
    chrome_path: Path
    chrome_debug_port: int
    chrome_user_data_dir: Path
    chrome_profile: str
    owner_user_id: str | None

    @classmethod
    def from_env(cls) -> "Config":
        candidates = [
            Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            Path("/usr/bin/google-chrome"),
            Path("/usr/bin/chromium"),
        ]
        chrome = Path(os.getenv("CHROME_PATH", "")).expanduser()
        if not chrome.is_file():
            chrome = next((candidate for candidate in candidates if candidate.is_file()), Path(""))
        return cls(
            supabase_url=os.environ["SUPABASE_URL"].rstrip("/"),
            supabase_key=os.getenv("SUPABASE_SECRET_KEY") or os.environ["SUPABASE_PUBLISHABLE_KEY"],
            supabase_email=os.getenv("SUPABASE_EMAIL", "").strip() or None,
            supabase_password=os.getenv("SUPABASE_PASSWORD") or None,
            poll_seconds=float(os.getenv("POLL_INTERVAL_SECONDS", "1.5")),
            idle_timeout_seconds=float(os.getenv("BROWSER_IDLE_TIMEOUT_SECONDS", "600")),
            chrome_path=chrome,
            chrome_debug_port=int(os.getenv("CHROME_DEBUG_PORT", "9222")),
            chrome_user_data_dir=Path(
                os.getenv("CHROME_USER_DATA_DIR", str(Path.home() / ".hermes" / "chrome-mirror"))
            ).expanduser(),
            chrome_profile=os.getenv("CHROME_PROFILE_DIRECTORY", "Default"),
            owner_user_id=os.getenv("OWNER_USER_ID", "").strip() or None,
        )


class LocalChromeRunner:
    PROVIDER = "agent_browser"

    def __init__(self, config: Config) -> None:
        self.config = config
        self._access_token: str | None = None
        self._access_token_expires_at = 0.0
        self._chrome_launched = False
        # session id -> open page; closed when the session completes so the
        # owner's tab list stays tidy.
        self._pages: dict[str, Any] = {}
        # One sync driver for this runner; starting a second driver while the
        # first owns its event loop fails even for another legitimate session.
        self._playwright: Any = None
        self._browser: Any = None
        self._page_targets: dict[str, str] = {}
        self._session_keys: dict[str, tuple] = {}
        self._observations: dict[str, BrowserObservation] = {}

    # ------------------------------------------------------------------
    # Supabase
    # ------------------------------------------------------------------

    def rest(self, method: str, path: str, body: Any | None = None, prefer: str | None = None) -> Any:
        url = f"{self.config.supabase_url}/rest/v1/{path}"
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json", **self._supabase_headers()}
        if prefer:
            headers["Prefer"] = prefer
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as response:
                raw = response.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            if error.code != 401 or not self.config.supabase_email:
                raise
            self._authenticate(force=True)
            headers["Authorization"] = f"Bearer {self._access_token}"
            req = urllib.request.Request(url, data=data, headers=headers, method=method)
            with urllib.request.urlopen(req, timeout=30) as response:
                raw = response.read()
                return json.loads(raw) if raw else None

    def _supabase_headers(self) -> dict[str, str]:
        headers = {"apikey": self.config.supabase_key}
        if self.config.supabase_email:
            headers["Authorization"] = f"Bearer {self._authenticate()}"
        elif not self.config.supabase_key.startswith("sb_secret_"):
            headers["Authorization"] = f"Bearer {self.config.supabase_key}"
        return headers

    def _authenticate(self, *, force: bool = False) -> str:
        if not force and self._access_token and time.time() < self._access_token_expires_at:
            return self._access_token
        if not self.config.supabase_email or not self.config.supabase_password:
            raise RuntimeError("SUPABASE_EMAIL and SUPABASE_PASSWORD are required for scoped runner auth.")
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

    # ------------------------------------------------------------------
    # Chrome
    # ------------------------------------------------------------------

    def _port_listening(self) -> bool:
        try:
            with socket.create_connection(("127.0.0.1", self.config.chrome_debug_port), timeout=2):
                return True
        except OSError:
            return False

    def ensure_chrome(self) -> None:
        if self._port_listening():
            return
        if not self.config.chrome_path.is_file():
            raise ActionError("chrome_missing", "Google Chrome was not found on this machine.")
        if self._chrome_launched:
            # We already tried once this process run; the flag may have been
            # swallowed by a running instance. Give the owner an actionable fix.
            raise ActionError(
                "chrome_not_debuggable",
                "Chrome is not exposing its debug port. Quit Chrome, then re-run this runner "
                "so it can relaunch Chrome with --remote-debugging-port.",
            )
        self._ensure_mirror()
        args = [
            f"--user-data-dir={self.config.chrome_user_data_dir}",
            f"--profile-directory={self.config.chrome_profile}",
            f"--remote-debugging-port={self.config.chrome_debug_port}",
            "--remote-allow-origins=*",
            "--no-first-run",
            "--no-default-browser-check",
            "--start-maximized",
        ]
        if os.uname().sysname == "Darwin":
            # LaunchServices is required on macOS: a bare binary launch does
            # not bind the debug port reliably, and remote debugging refuses
            # the default user-data-dir (Chrome 136+).
            subprocess.Popen(
                ["open", "-na", "Google Chrome", "--args", *args],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            subprocess.Popen(
                [str(self.config.chrome_path), *args],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        self._chrome_launched = True
        for _ in range(25):
            if self._port_listening():
                return
            time.sleep(1)
        raise ActionError("chrome_start_timeout", "Chrome did not open its debug port in time.")

    def _ensure_mirror(self) -> None:
        """Create the debuggable profile mirror from the owner's real Chrome.

        Only macOS needs this: remote debugging is refused on the default
        user-data-dir. The mirror is a copy of the real profile (caches
        excluded) so logins and cookies carry over. Refresh it by deleting the
        mirror and restarting the runner.
        """
        if self.config.chrome_user_data_dir.is_dir() or os.uname().sysname != "Darwin":
            return
        real = Path.home() / "Library/Application Support/Google/Chrome"
        if not real.is_dir():
            raise ActionError("chrome_profile_missing", "The Chrome profile directory was not found.")
        excludes = [
            "Cache", "Code Cache", "GPUCache", "GraphiteDawnCache", "DawnCache",
            "DawnGraphiteCache", "GrShaderCache", "ShaderCache", "GPUPersistentCache",
            "Crashpad", "CrashpadMetrics*", "BrowserMetrics", "Dictionaries",
            "OptimizationHintsPredictionModels",
        ]
        cmd = ["rsync", "-a", "--delete"]
        for pattern in excludes:
            cmd.extend(["--exclude", pattern])
        cmd.extend([f"{real}/", f"{self.config.chrome_user_data_dir}/"])
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        if result.returncode != 0:
            raise ActionError("chrome_mirror_failed", f"Could not mirror the Chrome profile: {result.stderr[:300]}")

    def _cdp_websocket_url(self) -> str:
        with urllib.request.urlopen(
            f"http://127.0.0.1:{self.config.chrome_debug_port}/json/version", timeout=10
        ) as response:
            info = json.loads(response.read())
        browser_id = info["webSocketDebuggerUrl"].rsplit("/", 1)[-1]
        return f"ws://127.0.0.1:{self.config.chrome_debug_port}/devtools/browser/{browser_id}"

    @staticmethod
    def _session_key(session: dict[str, Any]) -> tuple:
        return tuple(session.get(key) for key in ("id", "provider", "owner_user_id", "installation_id", "organization_id"))

    @staticmethod
    def _target_id(context: Any, page: Any) -> str:
        cdp = context.new_cdp_session(page)
        try:
            return cdp.send("Target.getTargetInfo")["targetInfo"]["targetId"]
        finally:
            cdp.detach()

    def _page_for(self, session: dict[str, Any]) -> Any:
        """Keep the original tab and identity across reconnects; never substitute."""
        session_id = session["id"]
        key = self._session_key(session)
        bound = self._session_keys.get(session_id)
        if bound is not None and bound != key:
            raise ActionError("session_owner_mismatch", "The browser session identity changed.")
        connected = self._browser is not None and self._browser.is_connected()
        page = self._pages.get(session_id)
        if connected and page is not None:
            if page.is_closed():
                raise ActionError("session_page_unavailable", "The original session tab is closed; request a new session.")
            return page
        if self._playwright is None:
            from playwright.sync_api import sync_playwright
            self._playwright = sync_playwright().start()
        if not connected:
            if self._browser is not None:
                try:
                    self._browser.close()
                except Exception:
                    pass
            self._browser = None
            try:
                self._browser = self._playwright.chromium.connect_over_cdp(self._cdp_websocket_url(), timeout=10000)
            except Exception:
                if not self._pages:
                    self._playwright.stop()
                    self._playwright = None
                raise
            # Handles from the old transport cannot be reused, but their CDP
            # target ids remain authoritative for every active session.
            self._pages.clear()
            self._observations.clear()
        contexts = self._browser.contexts
        if len(contexts) != 1:
            raise ActionError("ambiguous_browser_context", "Cannot identify the owner's browser context.")
        context = contexts[0]
        target = self._page_targets.get(session_id)
        if target is not None:
            matches = [candidate for candidate in context.pages
                if not candidate.is_closed() and self._target_id(context, candidate) == target]
            if len(matches) != 1:
                raise ActionError("session_page_unavailable", "The original session tab is unavailable; request a new session.")
            page = matches[0]
        else:
            page = context.new_page()
            self._page_targets[session_id] = self._target_id(context, page)
            self._session_keys[session_id] = key
        self._pages[session_id] = page
        return page

    def _close_page(self, session_id: str) -> None:
        self._observations.pop(session_id, None)
        self._session_keys.pop(session_id, None)
        target = self._page_targets.pop(session_id, None)
        try:
            page = self._pages.pop(session_id, None)
            if page is None and target and self._browser is not None and self._browser.is_connected():
                # Another session may have reconnected first, leaving this
                # tab known by target id but without a handle in the new cache.
                matches = [candidate for context in self._browser.contexts for candidate in context.pages
                    if not candidate.is_closed() and self._target_id(context, candidate) == target]
                page = matches[0] if len(matches) == 1 else None
            if page is not None and not page.is_closed():
                page.close()
        except Exception:
            pass
        # A different active session must keep its connection and event loop.
        if self._session_keys:
            return
        try:
            if self._browser is not None:
                self._browser.close()
        except Exception:
            pass
        finally:
            self._browser = None
        try:
            if self._playwright is not None:
                self._playwright.stop()
        finally:
            self._playwright = None

    # ------------------------------------------------------------------
    # Session lifecycle
    # ------------------------------------------------------------------

    def tick(self) -> None:
        self._start_queued()
        self._execute_actions()
        active = self.rest(
            "GET",
            f"browser_sessions?provider=eq.{self.PROVIDER}{self._owner()}&status=in.(running,starting,paused,takeover)&select=*&limit=20",
        ) or []
        for session in active:
            self._control(session)

    def _start_queued(self) -> None:
        queued = self.rest(
            "GET",
            f"browser_sessions?provider=eq.{self.PROVIDER}{self._owner()}&status=eq.queued&select=*&order=created_at.asc&limit=1",
        ) or []
        for session in queued:
            claimed = self.rest(
                "PATCH",
                f"browser_sessions?id=eq.{session['id']}&status=eq.queued",
                {"status": "starting", "updated_at": utc_now().isoformat()},
                "return=representation",
            ) or []
            if not claimed:
                continue
            try:
                self.ensure_chrome()
                self.rest(
                    "PATCH",
                    f"browser_sessions?id=eq.{session['id']}",
                    {
                        "status": "running",
                        "started_at": utc_now().isoformat(),
                        "last_action_at": utc_now().isoformat(),
                        "updated_at": utc_now().isoformat(),
                    },
                )
                self._event(session, "started", "Browser session started in your Chrome.")
            except ActionError as error:
                self._patch_session(session["id"], {
                    "status": "failed",
                    "error_code": error.code,
                    "error_message": error.message[:1000],
                    "completed_at": utc_now().isoformat(),
                    "updated_at": utc_now().isoformat(),
                })
                self._event(session, "failed", f"Browser session failed: {error.code}.")

    def _control(self, session: dict[str, Any]) -> None:
        if session["expires_at"] <= utc_now().isoformat():
            self._release(session, "completed", "Browser session reached its time limit.")
            return
        if session["status"] == "running" and session.get("last_action_at"):
            last_action = parse_iso(session["last_action_at"])
            if last_action is not None:
                idle_seconds = (utc_now() - last_action).total_seconds()
                if idle_seconds > self.config.idle_timeout_seconds:
                    self._event(session, "idle_timeout", "Browser session released after inactivity.")
                    self._release(session, "completed", "Browser session released after inactivity.")
                    return
        if session["desired_state"] == "cancelled":
            self._release(session, "cancelled", "Browser session cancelled.")
            return
        desired = session["desired_state"]
        if desired in {"paused", "takeover", "running"} and desired != session["status"]:
            observation = self._observations.get(session["id"])
            if observation:
                observation.invalidate()
            self._patch_session(session["id"], {"status": desired, "updated_at": utc_now().isoformat()})
            self._event(session, "resumed" if desired == "running" else desired, f"Browser session moved to {desired}.")

    def _release(self, session: dict[str, Any], status: str, summary: str) -> None:
        self._patch_session(session["id"], {
            "status": status,
            "completed_at": utc_now().isoformat(),
            "updated_at": utc_now().isoformat(),
        })
        self._event(session, status, summary)
        self._close_page(session["id"])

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
    # Actions
    # ------------------------------------------------------------------

    def _execute_actions(self) -> None:
        actions = self.rest(
            "GET",
            f"browser_actions?provider=eq.{self.PROVIDER}{self._owner()}&status=eq.pending&select=*&order=created_at.asc&limit=5",
        ) or []
        for action in actions:
            self._execute_action(action)

    def _owner(self) -> str:
        """Scope every queue query to this runner's owner when configured, so
        two users running runners on their own machines never claim each
        other's sessions."""
        return f"&owner_user_id=eq.{self.config.owner_user_id}" if self.config.owner_user_id else ""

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
        except Exception as error:  # noqa: BLE001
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

    def _dispatch(self, session: dict[str, Any], action: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        page = self._page_for(session)
        connected = time.monotonic()
        current = (self.rest("GET", f"browser_sessions?id=eq.{session['id']}&select=*&limit=1") or [None])[0]
        if not current or current.get("status") != "running" or current.get("desired_state") != "running":
            raise ActionError("session_not_running", "The browser session is paused, stopping or under human control.")
        if self._session_key(current) != self._session_key(session):
            raise ActionError("session_owner_mismatch", "The browser session identity changed before execution.")
        if current["expires_at"] <= utc_now().isoformat():
            raise ActionError("session_expired", "The browser session has expired.")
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
        observation = self._observations.get(session["id"])
        if observation is None or observation.page is not page:
            observation = BrowserObservation(page)
            self._observations[session["id"]] = observation
        try:
            result = execute_page_action(page, observation, action["action"], action.get("args") or {})
        except ObservationError as error:
            adapted = ActionError(error.code, error.message)
            adapted.observation = error.observation
            raise adapted from error
        completed = time.monotonic()
        result["timings_ms"] = {"connection": round((connected-started)*1000, 2), "action": round((completed-connected)*1000, 2), "total": round((completed-started)*1000, 2), "clock": "worker_monotonic"}
        return result


def main() -> None:
    config = Config.from_env()
    runner = LocalChromeRunner(config)
    while True:
        try:
            runner.tick()
        except Exception as error:  # noqa: BLE001
            print(json.dumps({"level": "error", "event": "runner_tick_failed", "detail": str(error)[:500]}), flush=True)
        time.sleep(config.poll_seconds)


if __name__ == "__main__":
    main()
