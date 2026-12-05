"""The mail side of the pipeline, through the owner's own Composio account.

What is actually possible here is narrower than it first looks, and the shape
of this module reflects it rather than papering over it:

  * reading is unrestricted — GMAIL_FETCH_EMAILS is a `read` tool, so watching
    for replies and moving cards happens with no approval and no attention;
  * sending is not — GMAIL_SEND_EMAIL and GMAIL_REPLY_TO_THREAD are `approval`
    tools in the policy catalog, and none of the Gmail tools accept an
    attachment at all;

so the pipeline writes a draft (GMAIL_CREATE_EMAIL_DRAFT, a `draft` tool that
needs no approval) and says so on the card. An email-only posting therefore
ends up one click from sent rather than sent — which is the honest outcome,
because a resume that cannot be attached is not an application.

Applications through an ATS form do not touch this module; that is the channel
that runs end to end on its own.
"""

from __future__ import annotations

import json
import subprocess

TOOLKIT = "gmail"
VERSION = "20260826_00"
FETCH_TOOL = "GMAIL_FETCH_EMAILS"
DRAFT_TOOL = "GMAIL_CREATE_EMAIL_DRAFT"

# Why an email-only posting stops short of sent. Shown verbatim on the card.
DRAFT_NOTICE = (
    "This posting only takes applications by email, and mail sending needs "
    "your approval, so the letter is waiting as a draft in Gmail. Attach the "
    "resume and send it."
)


class MailError(RuntimeError):
    """A Composio call failed, in words fit for the owner."""


class Mailer:
    """Runs personal_composio_cli inside the owner's container."""

    def __init__(self, run_in_container, account_id: str) -> None:
        # run_in_container(argv: list[str]) -> CompletedProcess
        self.run = run_in_container
        self.account_id = account_id

    def _execute(self, tool: str, arguments: dict) -> dict:
        completed = self.run([
            "python3", "/opt/hermes/personal_composio_cli.py", "execute",
            "--toolkit", TOOLKIT, "--tool", tool, "--version", VERSION,
            "--account", self.account_id,
            "--args-json", json.dumps(arguments, ensure_ascii=False),
        ])
        if completed.returncode != 0:
            raise MailError(_short(completed.stderr) or f"{tool} failed.")
        try:
            payload = json.loads(completed.stdout or "{}")
        except json.JSONDecodeError as error:
            raise MailError(f"{tool} returned something that is not JSON.") from error
        if isinstance(payload, dict) and payload.get("error"):
            raise MailError(_short(str(payload["error"])))
        return payload if isinstance(payload, dict) else {}

    def replies(self, since_query: str, limit: int = 50) -> list[dict]:
        """Recent mail matching a Gmail search, newest first."""
        payload = self._execute(FETCH_TOOL, {
            "query": since_query,
            "max_results": min(limit, 50),
            "verbose": True,
        })
        messages = _dig(payload, "messages") or _dig(payload, "data", "messages") or []
        return [message for message in messages if isinstance(message, dict)]

    def draft(self, *, to: str, subject: str, body: str, thread_id: str | None = None) -> str | None:
        arguments = {"recipient_email": to, "subject": subject, "body": body, "is_html": False}
        if thread_id:
            arguments["thread_id"] = thread_id
        payload = self._execute(DRAFT_TOOL, arguments)
        draft_id = _dig(payload, "id") or _dig(payload, "data", "id") or _dig(payload, "draft_id")
        return str(draft_id) if draft_id else None


def reply_query(company: str, days: int = 45) -> str:
    """A Gmail search for anything the company may have sent back.

    Matching on the company name rather than a thread id is deliberate: an ATS
    acknowledgement comes from a no-reply address on a thread the pipeline
    never created, so there is no thread to follow.
    """
    safe = company.replace('"', " ").strip()
    return f'newer_than:{days}d ("{safe}" OR from:{safe.lower().replace(" ", "")})'


def message_text(message: dict) -> tuple[str, str]:
    """(subject, body) out of whatever shape the tool returned."""
    subject = _dig(message, "subject") or _dig(message, "payload", "subject") or ""
    body = (
        _dig(message, "messageText")
        or _dig(message, "body")
        or _dig(message, "snippet")
        or _dig(message, "preview", "body")
        or ""
    )
    return str(subject), str(body)


def _dig(payload, *path):
    current = payload
    for key in path:
        if not isinstance(current, dict):
            return None
        current = current.get(key)
    return current


def _short(value: str | None, limit: int = 240) -> str:
    return " ".join((value or "").split())[:limit]
