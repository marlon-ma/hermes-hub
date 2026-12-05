"""The guardrails, and the two ways an application can leave the building.

The owner chose full autonomy: applications go out without a per-application
approval. That makes this module the only thing standing between a bad run and
thirty embarrassing emails, so the checks live here, in one place, and every
one of them is a number the owner set in Setup.

The rules, in the order they are checked:

  1. sending is off entirely (the kill switch);
  2. the score is below the owner's threshold;
  3. today's cap is already spent;
  4. this company already got an application for this role;
  5. there is nothing to send (no tailored resume);
  6. there is nowhere to send it (no apply URL and no address).

Anything that trips returns a reason, which is written to the application row
and shown on the card. Silence is never the answer.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

MAX_PER_COMPANY_PER_RUN = 3


@dataclass
class Limits:
    auto_apply: bool
    score_threshold: int
    daily_cap: int

    @classmethod
    def from_profile(cls, profile: dict) -> "Limits":
        return cls(
            auto_apply=bool(profile.get("auto_apply")),
            score_threshold=int(profile.get("score_threshold") or 0),
            daily_cap=int(profile.get("daily_cap") or 0),
        )


def channel(posting: dict) -> str | None:
    """How this posting can be applied to, or None if it cannot."""
    if posting.get("apply_url") or posting.get("url"):
        return "ats_form"
    if posting.get("apply_email"):
        return "email"
    return None


def blocked_reason(
    *,
    limits: Limits,
    application: dict,
    posting: dict,
    sent_today: int,
    sent_this_run_to_company: int,
    already_applied_titles: set[str],
    dry_run: bool,
) -> str | None:
    """None means send it. Anything else is why it stayed put."""
    if dry_run:
        return "Dry run — tailored but not sent."
    if not limits.auto_apply:
        return "Sending is turned off, so this was prepared but not sent."

    score = application.get("match_score")
    if score is None:
        return "Not scored yet."
    if score < limits.score_threshold:
        return f"Scored {score}, below your {limits.score_threshold} threshold."

    if limits.daily_cap <= 0:
        return "Your daily cap is zero."
    if sent_today >= limits.daily_cap:
        return f"Today's cap of {limits.daily_cap} applications is already spent."

    # One company flooding a run is a sign the criteria are too loose, not an
    # opportunity. Three is enough to cover a genuine multi-team opening.
    if sent_this_run_to_company >= MAX_PER_COMPANY_PER_RUN:
        return f"Already applied to {MAX_PER_COMPANY_PER_RUN} roles at {posting.get('company')} in this run."

    if _title_key(posting) in already_applied_titles:
        return f"You have already applied to this role at {posting.get('company')}."

    if not application.get("tailored_resume_markdown"):
        return "No tailored resume was produced, so there was nothing to send."

    if channel(posting) is None:
        return "The posting gives no way to apply — no form and no address."

    return None


def _title_key(posting: dict) -> str:
    return f"{(posting.get('company') or '').strip().lower()}::{(posting.get('title') or '').strip().lower()}"


def applied_title_keys(rows: list[dict]) -> set[str]:
    """Company+title keys for everything already sent, for the repeat check."""
    keys = set()
    for row in rows:
        posting = row.get("job_hunt_postings") or row.get("posting") or {}
        if posting:
            keys.add(_title_key(posting))
    return keys


def sent_since(rows: list[dict], hours: int = 24) -> int:
    """How many applications actually went out in the last `hours`."""
    cutoff = datetime.now(UTC) - timedelta(hours=hours)
    count = 0
    for row in rows:
        stamp = row.get("applied_at")
        if not stamp:
            continue
        try:
            when = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        except ValueError:
            continue
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        if when >= cutoff:
            count += 1
    return count


# ------------------------------------------------------------------- by email

def email_subject(posting: dict, applicant: dict) -> str:
    name = applicant.get("full_name") or "Application"
    return f"Application: {posting.get('title', 'your open role')} — {name}"


def email_body(posting: dict, applicant: dict, cover_letter: str | None) -> str:
    """The letter, or a short honest note when there is no letter.

    The fallback deliberately does not imitate a cover letter: if the model did
    not write one, saying so in two lines reads better than filler.
    """
    if cover_letter:
        return cover_letter.strip()
    name = applicant.get("full_name") or "the attached resume"
    return (
        f"Hello,\n\nI would like to apply for {posting.get('title', 'the open role')}"
        f"{' at ' + posting['company'] if posting.get('company') else ''}. "
        "My resume is attached.\n\n"
        f"Best regards,\n{name}"
    )
