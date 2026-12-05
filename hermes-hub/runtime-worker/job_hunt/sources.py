"""Discovery: read public ATS job boards.

Every vendor here publishes a documented, unauthenticated JSON endpoint that
backs its own careers page. That is the whole reason the pipeline is scoped to
these five: no login, no session to keep alive, no terms-of-service problem,
and a stable shape that does not break when a company restyles its site.

Response envelopes for Greenhouse, Lever, and Ashby were checked against live
boards. SmartRecruiters and Workable follow their published shapes and are
read defensively — a renamed field yields a skipped posting, never a crash.

stdlib only: the worker's requirements.txt carries PyYAML and nothing else.
"""

from __future__ import annotations

import html
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import UTC, datetime

USER_AGENT = "hermes-job-hunt/1.0 (+https://example.com)"
TIMEOUT = 30
MAX_JD_CHARS = 60000

VENDORS = ("greenhouse", "lever", "ashby", "smartrecruiters", "workable")

_TAG = re.compile(r"<[^>]+>")
_BLANKS = re.compile(r"\n{3,}")
_BLOCK_END = re.compile(r"</(p|div|li|h[1-6]|tr|section)>", re.I)
_BREAK = re.compile(r"<br\s*/?>", re.I)


class SourceError(RuntimeError):
    """A board could not be read. Carries text fit to show the owner."""


@dataclass
class Posting:
    """One opening, normalized across vendors."""

    ats_vendor: str
    external_id: str
    url: str
    company: str
    title: str
    apply_url: str | None = None
    apply_email: str | None = None
    location: str | None = None
    compensation: str | None = None
    jd_text: str | None = None
    posted_at: str | None = None
    extra: dict = field(default_factory=dict)


def html_to_text(value: str | None) -> str:
    """Flatten an HTML job description into readable plain text.

    Greenhouse double-escapes its `content` field, so unescaping twice is
    correct there and harmless elsewhere (a second pass over text with no
    entities left is a no-op).
    """
    if not value:
        return ""
    text = html.unescape(html.unescape(value))
    text = _BREAK.sub("\n", text)
    text = _BLOCK_END.sub("\n", text)
    text = _TAG.sub("", text)
    text = text.replace("\r", "")
    lines = [line.strip() for line in text.split("\n")]
    return _BLANKS.sub("\n\n", "\n".join(lines)).strip()[:MAX_JD_CHARS]


def _get_json(url: str, opener=urllib.request.urlopen):
    request = urllib.request.Request(url, headers={
        "accept": "application/json",
        "user-agent": USER_AGENT,
    })
    try:
        with opener(request, timeout=TIMEOUT) as response:
            return json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise SourceError("That board does not exist — check the name in the careers URL.") from error
        raise SourceError(f"The board returned HTTP {error.code}.") from error
    except urllib.error.URLError as error:
        raise SourceError(f"The board could not be reached: {error.reason}") from error
    except json.JSONDecodeError as error:
        raise SourceError("The board returned something that is not JSON.") from error


def _epoch_ms_to_iso(value) -> str | None:
    try:
        return datetime.fromtimestamp(int(value) / 1000, UTC).isoformat()
    except (TypeError, ValueError, OSError, OverflowError):
        return None


def _text(value) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


# --------------------------------------------------------------------- vendors

def fetch_greenhouse(slug: str, opener=urllib.request.urlopen) -> list[Posting]:
    url = f"https://boards-api.greenhouse.io/v1/boards/{urllib.parse.quote(slug)}/jobs?content=true"
    payload = _get_json(url, opener)
    postings = []
    for job in payload.get("jobs") or []:
        job_id = str(job.get("id") or "")
        absolute = _text(job.get("absolute_url"))
        if not job_id or not absolute:
            continue
        location = job.get("location") or {}
        postings.append(Posting(
            ats_vendor="greenhouse",
            external_id=job_id,
            url=absolute,
            # The board's own apply form, which is the same for every company
            # on Greenhouse and is what the browser stage drives.
            apply_url=f"https://boards.greenhouse.io/{slug}/jobs/{job_id}#app",
            company=_text(job.get("company_name")) or slug,
            title=_text(job.get("title")) or "Untitled role",
            location=_text(location.get("name")) if isinstance(location, dict) else None,
            jd_text=html_to_text(job.get("content")),
            posted_at=_text(job.get("first_published")) or _text(job.get("updated_at")),
        ))
    return postings


def fetch_lever(slug: str, opener=urllib.request.urlopen) -> list[Posting]:
    url = f"https://api.lever.co/v0/postings/{urllib.parse.quote(slug)}?mode=json"
    payload = _get_json(url, opener)
    if isinstance(payload, dict) and payload.get("ok") is False:
        raise SourceError("That board does not exist — check the name in the careers URL.")
    postings = []
    for job in payload if isinstance(payload, list) else []:
        job_id = _text(job.get("id"))
        hosted = _text(job.get("hostedUrl"))
        if not job_id or not hosted:
            continue
        categories = job.get("categories") or {}
        body = "\n\n".join(filter(None, [
            _text(job.get("descriptionPlain")),
            _text(job.get("additionalPlain")),
            *[
                f"{_text(entry.get('text')) or ''}\n{html_to_text(entry.get('content'))}"
                for entry in (job.get("lists") or [])
                if isinstance(entry, dict)
            ],
        ]))
        postings.append(Posting(
            ats_vendor="lever",
            external_id=job_id,
            url=hosted,
            apply_url=_text(job.get("applyUrl")) or f"{hosted}/apply",
            company=slug,
            title=_text(job.get("text")) or "Untitled role",
            location=_text(categories.get("location")) if isinstance(categories, dict) else None,
            compensation=_text(categories.get("commitment")) if isinstance(categories, dict) else None,
            jd_text=body[:MAX_JD_CHARS],
            posted_at=_epoch_ms_to_iso(job.get("createdAt")),
        ))
    return postings


def fetch_ashby(slug: str, opener=urllib.request.urlopen) -> list[Posting]:
    url = (
        "https://api.ashbyhq.com/posting-api/job-board/"
        f"{urllib.parse.quote(slug)}?includeCompensation=true"
    )
    payload = _get_json(url, opener)
    postings = []
    for job in payload.get("jobs") or []:
        job_id = _text(job.get("id"))
        job_url = _text(job.get("jobUrl"))
        if not job_id or not job_url:
            continue
        if job.get("isListed") is False:
            continue
        compensation = job.get("compensation") or {}
        summary = None
        if isinstance(compensation, dict):
            summary = _text(compensation.get("compensationTierSummary"))
        postings.append(Posting(
            ats_vendor="ashby",
            external_id=job_id,
            url=job_url,
            apply_url=_text(job.get("applyUrl")) or job_url,
            company=slug,
            title=_text(job.get("title")) or "Untitled role",
            location=_text(job.get("location")),
            compensation=summary,
            jd_text=(_text(job.get("descriptionPlain")) or html_to_text(job.get("descriptionHtml")))[:MAX_JD_CHARS],
            posted_at=_text(job.get("publishedAt")),
        ))
    return postings


def fetch_smartrecruiters(slug: str, opener=urllib.request.urlopen) -> list[Posting]:
    url = (
        "https://api.smartrecruiters.com/v1/companies/"
        f"{urllib.parse.quote(slug)}/postings?limit=100"
    )
    payload = _get_json(url, opener)
    postings = []
    for job in payload.get("content") or []:
        job_id = _text(job.get("id"))
        if not job_id:
            continue
        location = job.get("location") or {}
        where = None
        if isinstance(location, dict):
            where = ", ".join(filter(None, [
                _text(location.get("city")),
                _text(location.get("region")),
                _text(location.get("country")),
            ])) or None
        # The postings list carries no description; the detail endpoint does.
        # Discovery stays cheap, and the JD is filled in per posting below.
        postings.append(Posting(
            ats_vendor="smartrecruiters",
            external_id=job_id,
            url=_text(job.get("applyUrl")) or f"https://jobs.smartrecruiters.com/{slug}/{job_id}",
            apply_url=_text(job.get("applyUrl")),
            company=_text(job.get("company", {}).get("name")) if isinstance(job.get("company"), dict) else slug,
            title=_text(job.get("name")) or "Untitled role",
            location=where,
            posted_at=_text(job.get("releasedDate")),
            extra={"detail_url": f"https://api.smartrecruiters.com/v1/companies/{slug}/postings/{job_id}"},
        ))
    return postings


def hydrate_smartrecruiters(posting: Posting, opener=urllib.request.urlopen) -> Posting:
    """Fill in a SmartRecruiters description from its detail endpoint."""
    detail_url = posting.extra.get("detail_url")
    if not detail_url:
        return posting
    try:
        detail = _get_json(detail_url, opener)
    except SourceError:
        return posting
    sections = ((detail.get("jobAd") or {}).get("sections") or {})
    parts = []
    for key in ("companyDescription", "jobDescription", "qualifications", "additionalInformation"):
        section = sections.get(key)
        if isinstance(section, dict):
            parts.append(html_to_text(section.get("text")))
    posting.jd_text = "\n\n".join(filter(None, parts))[:MAX_JD_CHARS] or posting.jd_text
    return posting


def fetch_workable(slug: str, opener=urllib.request.urlopen) -> list[Posting]:
    url = (
        "https://apply.workable.com/api/v1/widget/accounts/"
        f"{urllib.parse.quote(slug)}?details=true"
    )
    payload = _get_json(url, opener)
    company = _text(payload.get("name")) or slug
    postings = []
    for job in payload.get("jobs") or []:
        shortcode = _text(job.get("shortcode"))
        job_url = _text(job.get("url")) or _text(job.get("application_url"))
        if not shortcode or not job_url:
            continue
        location = job.get("location") or {}
        where = None
        if isinstance(location, dict):
            where = ", ".join(filter(None, [
                _text(location.get("city")),
                _text(location.get("region")),
                _text(location.get("country")),
            ])) or None
        elif isinstance(location, str):
            where = _text(location)
        postings.append(Posting(
            ats_vendor="workable",
            external_id=shortcode,
            url=job_url,
            apply_url=_text(job.get("application_url")) or job_url,
            company=company,
            title=_text(job.get("title")) or "Untitled role",
            location=where,
            jd_text=html_to_text(job.get("description")),
            posted_at=_text(job.get("published_on")),
        ))
    return postings


_FETCHERS = {
    "greenhouse": fetch_greenhouse,
    "lever": fetch_lever,
    "ashby": fetch_ashby,
    "smartrecruiters": fetch_smartrecruiters,
    "workable": fetch_workable,
}


def fetch(vendor: str, slug: str, opener=urllib.request.urlopen) -> list[Posting]:
    """Read one board. Raises SourceError with owner-readable text."""
    fetcher = _FETCHERS.get(vendor)
    if fetcher is None:
        raise SourceError(f"{vendor} is not a supported job board.")
    return fetcher(slug, opener)
