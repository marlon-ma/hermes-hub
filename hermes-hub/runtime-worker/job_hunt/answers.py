"""Turning an application form into a list of things to type.

Every ATS renders a different form, and the same vendor renders a different
form per company (custom questions are the whole point of an ATS). So rather
than hard-coding selectors, the apply stage extracts the form's markup and asks
the model to map it onto the owner's answer bank.

The seed selectors below are hints, not rules: they are what Greenhouse, Lever,
and Ashby name their standard fields, which keeps the model from inventing a
selector for the four fields that are always the same.

Refusing is a first-class outcome. A required question with no answer on file
stops the application — an application filled in with a guess is worse than one
that did not go out.
"""

from __future__ import annotations

import json
import re

# What the pipeline knows how to answer, and where it reads each from.
IDENTITY_FIELDS = {
    "full_name": "the applicant's full name",
    "first_name": "the applicant's first name",
    "last_name": "the applicant's last name",
    "email": "the applicant's email address",
    "phone": "the applicant's phone number",
}

VENDOR_HINTS = {
    "greenhouse": (
        "Greenhouse forms use #first_name, #last_name, #email, #phone, a file "
        "input #resume, and a submit button #submit_app."
    ),
    "lever": (
        "Lever forms use input[name=name], input[name=email], input[name=phone], "
        "a file input input[name=resume], and a submit button of type submit."
    ),
    "ashby": (
        "Ashby forms use input[name=_systemfield_name], "
        "input[name=_systemfield_email], input[name=_systemfield_phone], and a "
        "file input; ids are generated, so prefer name attributes."
    ),
}

FORM_SYSTEM = """You convert one job application form into a list of browser steps.

Return JSON only:
{
  "steps": [
    {"action": "type",   "selector": "<css>", "text": "<value>", "label": "<the question>"},
    {"action": "upload", "selector": "<css>", "file": "resume",  "label": "Resume"},
    {"action": "click",  "selector": "<css>", "label": "<what it does>"}
  ],
  "submit_selector": "<css for the submit button>",
  "unanswered": [{"selector": "<css>", "label": "<the question>", "required": true|false}]
}

Rules:
  - Use only values from the answer bank and the applicant details given. Never
    invent an answer, and never guess at a demographic question.
  - A required field you cannot answer goes in `unanswered` with required:true.
    Do not emit a step for it.
  - Prefer stable selectors: an id, then a name attribute, then a data
    attribute. Never a generated class name.
  - Do not emit a step that clicks submit; return it as submit_selector.
  - Do not accept terms, consent, or marketing checkboxes unless the answer
    bank contains an explicit answer for that exact question."""


class FormError(RuntimeError):
    """The form could not be turned into a safe plan."""


def applicant_details(profile: dict) -> dict[str, str]:
    """The identity fields, derived once so both the form planner and the email
    channel address the person the same way."""
    full_name = (profile.get("full_name") or "").strip()
    first, _, last = full_name.partition(" ")
    details = {
        "full_name": full_name,
        "first_name": first,
        "last_name": last.strip(),
        "email": (profile.get("contact_email") or "").strip(),
        "phone": (profile.get("contact_phone") or "").strip(),
    }
    return {key: value for key, value in details.items() if value}


def plan_form(engine, html: str, vendor: str, profile: dict, max_tokens: int = 4096) -> dict:
    """Ask the model for a fill plan. Raises FormError on an unusable reply."""
    answers = {
        key: value
        for key, value in (profile.get("answer_bank") or {}).items()
        if isinstance(value, str) and value.strip()
    }
    user = (
        f"# The form\n\n{_condense(html)}\n\n"
        f"# Applicant details\n\n{json.dumps(applicant_details(profile), indent=2)}\n\n"
        f"# Answer bank\n\n{json.dumps(answers, indent=2)}\n\n"
        f"# Notes\n\n{VENDOR_HINTS.get(vendor, 'The vendor is unknown; read the markup.')}"
    )
    reply = engine.complete(FORM_SYSTEM, user, max_tokens=max_tokens)
    plan = _parse(reply)
    if not isinstance(plan.get("steps"), list):
        raise FormError("The form could not be read.")
    return _validate(plan)


def blocking_questions(plan: dict) -> list[str]:
    """Required questions the plan could not answer. Non-empty means stop."""
    return [
        str(entry.get("label") or entry.get("selector") or "an unnamed question")
        for entry in plan.get("unanswered") or []
        if isinstance(entry, dict) and entry.get("required")
    ]


_ALLOWED = {"type", "upload", "click"}
_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.MULTILINE)
# Scripts, styles, and inline SVG are most of a modern form's bytes and none of
# its meaning. Comments hide nothing useful either.
_NOISE = re.compile(
    r"<(script|style|svg|noscript)\b[^>]*>.*?</\1>|<!--.*?-->", re.S | re.I
)
_ATTRS = re.compile(r'\s(?:class|style|srcset|src|xmlns|viewBox|d)="[^"]*"', re.I)
MAX_FORM_CHARS = 60000


def _condense(html: str) -> str:
    """Strip a form's markup down to the parts that carry field identity."""
    cleaned = _NOISE.sub(" ", html or "")
    cleaned = _ATTRS.sub("", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned)
    return cleaned.strip()[:MAX_FORM_CHARS]


def _parse(text: str) -> dict:
    cleaned = _FENCE.sub("", (text or "").strip()).strip()
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start >= 0 and end > start:
        cleaned = cleaned[start:end + 1]
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as error:
        raise FormError("The form plan was not valid JSON.") from error
    if not isinstance(parsed, dict):
        raise FormError("The form plan was not an object.")
    return parsed


def _validate(plan: dict) -> dict:
    """Drop anything malformed rather than handing it to the browser."""
    steps = []
    for entry in plan["steps"]:
        if not isinstance(entry, dict):
            continue
        action = entry.get("action")
        selector = entry.get("selector")
        if action not in _ALLOWED or not isinstance(selector, str) or not selector.strip():
            continue
        if len(selector) > 500:
            continue
        step = {"action": action, "selector": selector.strip(), "label": str(entry.get("label") or "")[:200]}
        if action == "type":
            text = entry.get("text")
            if not isinstance(text, str) or not text.strip():
                continue
            step["text"] = text[:20000]
        if action == "upload":
            if entry.get("file") not in ("resume", "cover_letter"):
                continue
            step["file"] = entry["file"]
        steps.append(step)

    submit = plan.get("submit_selector")
    unanswered = [
        entry for entry in (plan.get("unanswered") or []) if isinstance(entry, dict)
    ]
    return {
        "steps": steps[:60],
        "submit_selector": submit.strip() if isinstance(submit, str) and submit.strip() else None,
        "unanswered": unanswered[:40],
    }
