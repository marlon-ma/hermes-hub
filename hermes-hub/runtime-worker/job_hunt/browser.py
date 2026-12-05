"""Driving the browser worker from the host, one action at a time.

The browser worker is a separate service that polls `browser_actions`. This
module is the caller's half: it opens a session, queues actions through the
`request_browser_action` RPC, and waits for each result. Everything it does is
therefore already governed by the agent's browser policy — the domain
allowlist, the maximum action level, and the session's own expiry — which is
the reason applications go through here rather than through a bare HTTP client.

ATS apply pages are the only domains this ever needs, and they are the only
ones the Job Hunt installation's policy allows.
"""

from __future__ import annotations

import time
import urllib.parse
from dataclasses import dataclass

# Every vendor's own apply host, plus the pattern companies use for a
# self-hosted board. The installation's policy is the enforcement point; this
# list is what ensure-job-hunt.py writes into it.
ATS_DOMAINS = [
    "boards.greenhouse.io",
    "job-boards.greenhouse.io",
    "*.greenhouse.io",
    "jobs.lever.co",
    "*.lever.co",
    "jobs.ashbyhq.com",
    "*.ashbyhq.com",
    "jobs.smartrecruiters.com",
    "*.smartrecruiters.com",
    "apply.workable.com",
    "*.workable.com",
]

SESSION_READY_TIMEOUT = 120.0
ACTION_TIMEOUT = 90.0
POLL_SECONDS = 2.0


class BrowserError(RuntimeError):
    """The browser could not do what was asked, in words fit for the owner."""


@dataclass
class Session:
    id: str
    domain: str


def domain_of(url: str) -> str:
    host = urllib.parse.urlsplit(url).netloc.lower()
    return host.split("@")[-1].split(":")[0]


class BrowserRunner:
    """One application's worth of browser work."""

    def __init__(self, bridge, runtime_id: str, installation_id: str, sleep=time.sleep) -> None:
        self.bridge = bridge
        self.runtime_id = runtime_id
        self.installation_id = installation_id
        self.sleep = sleep

    # ----------------------------------------------------------------- session

    def open(self, url: str, purpose: str) -> Session:
        domain = domain_of(url)
        if not domain:
            raise BrowserError("That posting has no usable web address.")
        session_id = self.bridge.rest(
            "rpc/request_browser_session_for_runtime",
            method="POST",
            payload={
                "target_runtime_id": self.runtime_id,
                "target_slug": None,
                "target_installation_id": self.installation_id,
                "target_domain": domain,
                "target_action": purpose[:160],
                "target_action_level": 3,
                "target_request_shared_live_view": False,
                "target_browser_profile_id": None,
                "target_provider": "steel",
            },
        )
        if not isinstance(session_id, str):
            raise BrowserError("The browser session was not accepted.")
        self._await_running(session_id)
        return Session(id=session_id, domain=domain)

    def _await_running(self, session_id: str) -> None:
        deadline = time.monotonic() + SESSION_READY_TIMEOUT
        while time.monotonic() < deadline:
            rows = self.bridge.rest("browser_sessions", query=[
                ("select", "status,error_message"),
                ("id", f"eq.{session_id}"),
            ])
            row = rows[0] if rows else None
            status = (row or {}).get("status")
            if status == "running":
                return
            if status in ("failed", "closed", "expired", "denied"):
                raise BrowserError(
                    (row or {}).get("error_message") or f"The browser session {status}."
                )
            if status == "awaiting_approval":
                raise BrowserError(
                    "The browser session needs approval, which the pipeline cannot give itself."
                )
            self.sleep(POLL_SECONDS)
        raise BrowserError("The browser session did not start in time.")

    def close(self, session: Session) -> None:
        """Best effort: a session left open expires on its own."""
        try:
            self.bridge.rest(
                "browser_sessions",
                method="PATCH",
                query=[("id", f"eq.{session.id}")],
                payload={"status": "closed"},
                prefer="return=minimal",
            )
        except Exception:  # noqa: BLE001 - teardown must never fail a run
            pass

    # ------------------------------------------------------------------ action

    def act(self, session: Session, action: str, args: dict | None = None) -> dict:
        action_id = self.bridge.rest(
            "rpc/request_browser_action",
            method="POST",
            payload={
                "target_runtime_id": self.runtime_id,
                "target_slug": None,
                "target_installation_id": self.installation_id,
                "target_session_id": session.id,
                "target_action": action,
                "target_args": args or {},
            },
        )
        if not isinstance(action_id, str):
            raise BrowserError(f"The browser refused the {action} request.")
        return self._await_action(action_id, action)

    def _await_action(self, action_id: str, action: str) -> dict:
        deadline = time.monotonic() + ACTION_TIMEOUT
        while time.monotonic() < deadline:
            rows = self.bridge.rest("browser_actions", query=[
                ("select", "status,result,error_message"),
                ("id", f"eq.{action_id}"),
            ])
            row = rows[0] if rows else None
            status = (row or {}).get("status")
            if status == "succeeded":
                result = (row or {}).get("result")
                return result if isinstance(result, dict) else {}
            if status in ("failed", "denied"):
                raise BrowserError(
                    (row or {}).get("error_message") or f"The {action} step {status}."
                )
            self.sleep(POLL_SECONDS)
        raise BrowserError(f"The {action} step did not finish in time.")

    # ------------------------------------------------------------- convenience

    def navigate(self, session: Session, url: str) -> dict:
        return self.act(session, "navigate", {"url": url})

    def form_html(self, session: Session) -> str:
        """The page's markup, preferring the form itself when there is one."""
        for selector in ("form", None):
            try:
                result = self.act(
                    session, "extract",
                    {"html": True, **({"selector": selector} if selector else {})},
                )
            except BrowserError:
                continue
            html = result.get("html")
            if isinstance(html, str) and len(html) > 200:
                return html
        raise BrowserError("The application form could not be read.")

    def run_plan(self, session: Session, steps: list[dict], files: dict[str, dict]) -> list[str]:
        """Execute a fill plan. Returns the labels that were filled in."""
        filled = []
        for step in steps:
            action = step["action"]
            if action == "type":
                self.act(session, "type", {"selector": step["selector"], "text": step["text"]})
            elif action == "click":
                self.act(session, "click", {"selector": step["selector"]})
            elif action == "upload":
                attachment = files.get(step["file"])
                if not attachment:
                    # A cover letter the model asked for but nobody wrote is
                    # not a failure; a missing resume is caught before this.
                    continue
                self.act(session, "upload", {
                    "selector": step["selector"],
                    "filename": attachment["filename"],
                    "content_base64": attachment["content_base64"],
                })
            filled.append(step.get("label") or step["selector"])
        return filled

    def screenshot(self, session: Session) -> dict:
        return self.act(session, "screenshot")
