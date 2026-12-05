"""Scoring and tailoring: the two stages that need a model.

This module runs inside the owner's personal container, where the model-gateway
credentials already live, and is driven by `python3 -m job_hunt judge`. It
never touches Supabase — the worker hands it a JSON file of candidates and
reads a JSON file of verdicts back.

The hard rule, restated in both prompts and enforced afterwards: tailoring may
reorder, re-weight, and reword what the resume already says. It may not add an
employer, a date, a degree, a title, or a number that is not in the base
resume. An application sent in someone's name that overstates their experience
is worse than no application.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

SCORE_SYSTEM = """You score how well one person's resume fits one job posting.

Return JSON only: {"score": <0-100>, "rationale": "<2-4 sentences>"}

Calibration:
  90-100  they have done this exact job before
  75-89   clearly qualified; a recruiter would advance them
  60-74   plausible; some required experience is missing or adjacent
  40-59   a stretch; the core of the role is not in the resume
  0-39    wrong function, wrong seniority, or a hard requirement they fail

The rationale must name the specific overlap and the specific gap. Write it to
the candidate, plainly. Do not flatter, and do not hedge with "may" or "could"
when the resume simply says."""

TAILOR_SYSTEM = """You rewrite one resume for one job posting.

Return JSON only:
{"resume_markdown": "<the full rewritten resume>", "cover_letter": "<or null>"}

You may:
  - reorder sections and bullets so the relevant work is first
  - reword a bullet to use the posting's vocabulary for the same thing
  - drop bullets that are irrelevant to this role
  - rewrite the summary line for this role

You may NOT, under any circumstance:
  - add an employer, title, date, degree, certification, or tool the base
    resume does not contain
  - change a number, a duration, or a scope
  - imply seniority or ownership the base resume does not state

Keep the resume's own markdown structure. If the base resume does not support
a requirement in the posting, leave it unaddressed — do not invent it."""


@dataclass
class Verdict:
    posting_id: str
    score: int
    rationale: str
    resume_markdown: str | None = None
    cover_letter: str | None = None
    error: str | None = None


def _clamp_score(value) -> int:
    try:
        return max(0, min(100, int(value)))
    except (TypeError, ValueError):
        return 0


def score_one(engine, base_resume: str, candidate: dict) -> tuple[int, str]:
    user = (
        f"# The job\n\nCompany: {candidate.get('company', '')}\n"
        f"Title: {candidate.get('title', '')}\n"
        f"Location: {candidate.get('location') or 'not stated'}\n\n"
        f"{(candidate.get('jd_text') or '')[:24000]}\n\n"
        f"# The resume\n\n{base_resume[:24000]}"
    )
    reply = engine.complete(SCORE_SYSTEM, user, max_tokens=1024)
    parsed = _parse(reply)
    rationale = parsed.get("rationale")
    return (
        _clamp_score(parsed.get("score")),
        rationale.strip() if isinstance(rationale, str) and rationale.strip()
        else "The model returned no rationale.",
    )


def tailor_one(engine, base_resume: str, candidate: dict, voice: str | None) -> tuple[str, str | None]:
    user = (
        f"# The job\n\nCompany: {candidate.get('company', '')}\n"
        f"Title: {candidate.get('title', '')}\n\n"
        f"{(candidate.get('jd_text') or '')[:24000]}\n\n"
        f"# The base resume — the only facts you may use\n\n{base_resume[:40000]}\n\n"
        + (f"# How their cover letters should read\n\n{voice[:2000]}\n" if voice else
           "# Cover letter\n\nWrite one only if the posting asks for one; otherwise return null.\n")
    )
    reply = engine.complete(TAILOR_SYSTEM, user, max_tokens=8192)
    parsed = _parse(reply)
    resume = parsed.get("resume_markdown")
    if not isinstance(resume, str) or not resume.strip():
        raise ValueError("The model returned no resume text")
    letter = parsed.get("cover_letter")
    return resume.strip(), letter.strip() if isinstance(letter, str) and letter.strip() else None


_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.MULTILINE)


def _parse(text: str) -> dict:
    """Parse a JSON reply, tolerating code fences and surrounding prose."""
    cleaned = _FENCE.sub("", (text or "").strip()).strip()
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start >= 0 and end > start:
        cleaned = cleaned[start:end + 1]
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


# ------------------------------------------------------------- honesty check

_NUMBER = re.compile(r"\b\d[\d,.]*\b")
_YEAR = re.compile(r"\b(19|20)\d{2}\b")


def unsupported_claims(base_resume: str, tailored: str) -> list[str]:
    """Years and figures in the tailored resume that the base resume never
    stated.

    A deliberately narrow check: it cannot catch every embellishment, but
    fabricated tenure and invented metrics are the two that would actually
    embarrass someone in an interview, and both show up as a number that was
    not there before.
    """
    def numbers(text: str) -> set[str]:
        return {match.group().rstrip(".,") for match in _NUMBER.finditer(text)}

    def years(text: str) -> set[str]:
        return {match.group() for match in _YEAR.finditer(text)}

    base_numbers, base_years = numbers(base_resume), years(base_resume)
    invented = sorted(
        (numbers(tailored) - base_numbers) | (years(tailored) - base_years)
    )
    return invented[:20]


def judge(
    engine,
    base_resume: str,
    candidates: list[dict],
    threshold: int,
    voice: str | None = None,
    on_progress=None,
) -> list[Verdict]:
    """Score every candidate; tailor the ones that clear the threshold."""
    verdicts: list[Verdict] = []
    for index, candidate in enumerate(candidates):
        posting_id = str(candidate.get("id") or "")
        try:
            score, rationale = score_one(engine, base_resume, candidate)
        except Exception as error:  # noqa: BLE001 - one bad posting must not end the run
            verdicts.append(Verdict(posting_id, 0, "", error=f"scoring failed: {error}"))
            if on_progress:
                on_progress(index + 1, len(candidates))
            continue

        verdict = Verdict(posting_id, score, rationale)
        if score >= threshold:
            try:
                resume, letter = tailor_one(engine, base_resume, candidate, voice)
                invented = unsupported_claims(base_resume, resume)
                if invented:
                    # Refusing to send beats sending something the person
                    # cannot stand behind in an interview.
                    verdict.error = (
                        "The tailored resume introduced figures that are not in your "
                        f"base resume ({', '.join(invented[:5])}), so it was not used."
                    )
                else:
                    verdict.resume_markdown = resume
                    verdict.cover_letter = letter
            except Exception as error:  # noqa: BLE001
                verdict.error = f"tailoring failed: {error}"
        verdicts.append(verdict)
        if on_progress:
            on_progress(index + 1, len(candidates))
    return verdicts
