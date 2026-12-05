"""Job Hunt runs: the worker half of the autonomous application pipeline.

The Hub inserts a `job_hunt_runs` row; this module claims it and drives six
stages, mirroring counts and progress back onto the row as it goes:

  1. discover  — read every enabled board on the watchlist (public JSON APIs)
  2. screen    — drop what the owner's own criteria already rule out
  3. judge     — score, and tailor the ones that clear the threshold
  4. apply     — submit through the company's ATS form, under hard caps
  5. follow up — read replies, move cards, draft nudges
  6. report    — final counts on the run row

Where each stage runs and why: stages 1, 2, 4 and 5 are HTTP, arithmetic, and
Supabase, so they run here on the host where the credentials already are.
Stage 3 needs a model, so it runs inside the owner's personal container
through `python3 -m job_hunt judge`, exactly as personal_import_job.py runs the
importer — the worker copies the package in, executes it, and reads JSON back.

Structured after PersonalImportJobHandler; the claim/lease/mirror mechanics are
the same on purpose.
"""

from __future__ import annotations

import base64
import json
import os
import pathlib
import subprocess
import tempfile
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from job_hunt import apply as guardrails
from job_hunt import browser as browser_module
from job_hunt import followup as followup_module
from job_hunt import mail as mail_module
from job_hunt import matching, sources

HUB_DIR = "/opt/hermes"
WORK_DIR = "/opt/data/job-hunt"
AGENT_USER = "agent:agent"
# The agent definition Job Hunt applies as. The registrar scopes a slug per
# runtime ("job-hunt-<runtime prefix>"), so lookups match on the prefix.
JOB_HUNT_SLUG = "job-hunt"

LEASE_MINUTES = 30
JUDGE_TIMEOUT = float(os.environ.get("HERMES_JOB_HUNT_JUDGE_TIMEOUT", "3600"))
FORM_TIMEOUT = float(os.environ.get("HERMES_JOB_HUNT_FORM_TIMEOUT", "300"))
# One board can publish hundreds of roles; scoring is the expensive stage, so
# the screen has to do the heavy lifting and this is the backstop.
MAX_JUDGED_PER_RUN = int(os.environ.get("HERMES_JOB_HUNT_MAX_JUDGED", "40"))
MAX_APPLIED_PER_RUN = int(os.environ.get("HERMES_JOB_HUNT_MAX_APPLIED", "25"))

PROFILE_COLUMNS = (
    "id,user_id,organization_id,runtime_id,base_resume_markdown,base_resume_filename,"
    "full_name,contact_email,contact_phone,criteria,answer_bank,auto_apply,"
    "score_threshold,daily_cap,follow_up_after_days,max_follow_ups,cover_letter_notes"
)
POSTING_COLUMNS = (
    "id,ats_vendor,url,url_hash,apply_url,apply_email,company,title,location,"
    "compensation,jd_text,posted_at"
)


def iso_now() -> str:
    return datetime.now(UTC).isoformat()


def _lease() -> str:
    return (datetime.now(UTC) + timedelta(minutes=LEASE_MINUTES)).isoformat()


def _short(value: str | None, limit: int = 400) -> str:
    return " ".join((value or "").split())[:limit]


class JobHuntRunHandler:
    """Claims and drives job_hunt_runs rows for the runtimes we serve."""

    def __init__(self) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self.package_source = pathlib.Path(__file__).resolve().parent / "job_hunt"
        self.staging_root = pathlib.Path(
            os.environ.get("HERMES_JOB_HUNT_UPLOAD_DIR", "/home/hermes/runtimes/job-hunt")
        )
        self.engine = os.environ.get("HERMES_JOB_HUNT_ENGINE", "openai")
        self.sleep = time.sleep

    # ------------------------------------------------------------------ queue

    def _reap(self, bridge: Any) -> None:
        """Fail our own runs whose lease expired — a worker restart mid-run."""
        try:
            bridge.rest(
                "job_hunt_runs",
                method="PATCH",
                query=[
                    ("status", "eq.running"),
                    ("claimed_by", f"eq.{bridge.user_id}"),
                    ("lease_expires_at", f"lt.{iso_now()}"),
                ],
                payload={
                    "status": "failed",
                    "error": "The run stopped when the worker restarted.",
                    "finished_at": iso_now(),
                    "updated_at": iso_now(),
                },
                prefer="return=minimal",
            )
        except Exception:  # noqa: BLE001 - reaping must never stall the poll loop
            pass

    def claim(self, bridge: Any) -> dict[str, Any] | None:
        self._reap(bridge)
        try:
            rows = bridge.rest("job_hunt_runs", query=[
                ("select", "id,organization_id,user_id,runtime_id,dry_run,trigger"),
                ("runtime_id", f"in.({','.join(bridge.runtime_ids)})"),
                ("status", "eq.queued"),
                ("order", "created_at.asc"),
                ("limit", "1"),
            ])
        except Exception as error:  # noqa: BLE001 - table may not exist on this env yet
            status = getattr(error, "status", None)
            if status != 404:
                print(f"job_hunt_claim_failed status={status}", flush=True)
            return None
        if not rows:
            return None
        row = rows[0]
        timestamp = iso_now()
        claimed = bridge.rest(
            "job_hunt_runs",
            method="PATCH",
            query=[("id", f"eq.{row['id']}"), ("status", "eq.queued"), ("claimed_by", "is.null")],
            payload={
                "claimed_at": timestamp,
                "claimed_by": bridge.user_id,
                "error": None,
                "lease_expires_at": _lease(),
                "started_at": timestamp,
                "status": "running",
                "stage": "discover",
                "updated_at": timestamp,
            },
            prefer="return=representation",
        )
        return claimed[0] if claimed else None

    def ensure_daily_runs(self, bridge: Any) -> None:
        """Queue one scheduled run per served runtime per calendar day.

        The schedule lives here rather than in the container's cron because the
        run has to exist as a row before anything can watch it — the Hub shows
        a queued run the moment the day turns over.
        """
        today = datetime.now(UTC).date().isoformat()
        try:
            profiles = bridge.rest("job_hunt_profiles", query=[
                ("select", "user_id,organization_id,runtime_id,auto_apply"),
                ("runtime_id", f"in.({','.join(bridge.runtime_ids)})"),
            ])
        except Exception:  # noqa: BLE001 - absent table is not an error here
            return
        for profile in profiles or []:
            try:
                existing = bridge.rest("job_hunt_runs", query=[
                    ("select", "id"),
                    ("user_id", f"eq.{profile['user_id']}"),
                    ("trigger", "eq.scheduled"),
                    ("created_at", f"gte.{today}T00:00:00+00:00"),
                    ("limit", "1"),
                ])
                if existing:
                    continue
                bridge.rest(
                    "job_hunt_runs",
                    method="POST",
                    payload={
                        "organization_id": profile["organization_id"],
                        "user_id": profile["user_id"],
                        "runtime_id": profile["runtime_id"],
                        "trigger": "scheduled",
                        "dry_run": False,
                    },
                    prefer="return=minimal",
                )
            except Exception as error:  # noqa: BLE001 - one owner must not block the rest
                print(f"job_hunt_schedule_failed user={profile.get('user_id')} {error}", flush=True)

    # -------------------------------------------------------------- container

    def _docker(self, args: list[str], timeout: float = 120) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [self.docker_bin, *args], check=False, capture_output=True, text=True, timeout=timeout,
        )

    def _must(self, completed: subprocess.CompletedProcess[str], action: str) -> None:
        if completed.returncode != 0:
            raise RuntimeError(f"{action} failed: {_short(completed.stderr, 240)}")

    def _container(self, runtime: Any, row: dict[str, Any]) -> str:
        target = runtime.targets.get(str(row.get("runtime_id") or ""))
        if target is None or not getattr(target, "container_ref", None):
            raise RuntimeError("No personal container is registered for this runtime")
        return str(target.container_ref)

    def _install_package(self, container: str) -> None:
        """Copy the pipeline package in fresh, so an updated worker never runs
        a stage against a stale in-container copy."""
        if not self.package_source.is_dir():
            raise RuntimeError("job_hunt package directory is missing on the worker host")
        self._must(
            self._docker(["exec", "--user", "0:0", container, "mkdir", "-p", HUB_DIR, WORK_DIR]),
            "Preparing the Job Hunt directories",
        )
        self._must(
            self._docker(["cp", str(self.package_source), f"{container}:{HUB_DIR}/"]),
            "Installing the Job Hunt package",
        )
        self._must(
            self._docker(["exec", "--user", "0:0", container, "chown", "-R", AGENT_USER,
                          f"{HUB_DIR}/job_hunt", WORK_DIR]),
            "Fixing Job Hunt directory ownership",
        )

    def _write_into(self, container: str, path: str, payload: dict) -> None:
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
            json.dump(payload, handle, ensure_ascii=False)
            local = handle.name
        try:
            self._must(self._docker(["cp", local, f"{container}:{path}"], timeout=300),
                       "Staging the pipeline input")
            self._must(self._docker(["exec", "--user", "0:0", container, "chown", AGENT_USER, path]),
                       "Fixing input ownership")
        finally:
            pathlib.Path(local).unlink(missing_ok=True)

    def _read_from(self, container: str, path: str) -> dict:
        completed = self._docker(["exec", container, "cat", path], timeout=120)
        self._must(completed, "Reading the pipeline result")
        try:
            return json.loads(completed.stdout or "{}")
        except json.JSONDecodeError as error:
            raise RuntimeError("The pipeline wrote a result that is not JSON") from error

    def _run_module(self, container: str, argv: list[str], timeout: float) -> None:
        completed = self._docker(
            ["exec", "--workdir", HUB_DIR, container, "python3", "-m", "job_hunt", *argv],
            timeout=timeout,
        )
        self._must(completed, "Running the pipeline stage")

    def _composio_runner(self, container: str):
        def run(argv: list[str]) -> subprocess.CompletedProcess[str]:
            return self._docker(["exec", container, *argv], timeout=180)
        return run

    # --------------------------------------------------------------- progress

    def _patch_run(self, bridge: Any, run_id: str, payload: dict[str, Any]) -> None:
        bridge.rest(
            "job_hunt_runs",
            method="PATCH",
            query=[("id", f"eq.{run_id}")],
            payload={**payload, "lease_expires_at": _lease(), "updated_at": iso_now()},
            prefer="return=minimal",
        )

    def _event(self, bridge: Any, row: dict, application_id: str | None,
               kind: str, summary: str, detail: dict | None = None) -> None:
        try:
            bridge.rest("job_hunt_events", method="POST", payload={
                "organization_id": row["organization_id"],
                "user_id": row["user_id"],
                "runtime_id": row["runtime_id"],
                "application_id": application_id,
                "run_id": row["id"],
                "kind": kind[:60],
                "summary": _short(summary, 2000),
                "detail": detail or {},
            }, prefer="return=minimal")
        except Exception:  # noqa: BLE001 - a lost event must not fail the stage
            pass

    def _patch_application(self, bridge: Any, application_id: str, payload: dict) -> None:
        bridge.rest(
            "job_hunt_applications",
            method="PATCH",
            query=[("id", f"eq.{application_id}")],
            payload={**payload, "updated_at": iso_now()},
            prefer="return=minimal",
        )

    # ----------------------------------------------------------------- stages

    def convert_staged_resume(self, bridge: Any, container: str, profile: dict) -> None:
        """Turn an uploaded PDF/DOCX into the markdown that tailoring needs.

        The Hub reads .md and .txt itself and stages everything else, because
        the tools that read a PDF live in the container, not in a Next.js
        route. A conversion that fails leaves a message on the profile in
        place of the resume text — silence would look like an empty resume.
        """
        filename = (profile.get("base_resume_filename") or "").strip()
        if not filename or filename.lower().endswith((".md", ".markdown", ".txt")):
            return
        if (profile.get("base_resume_markdown") or "").strip():
            return
        staged = self.staging_root / str(profile["user_id"])
        if not staged.is_dir():
            return
        candidates = sorted(
            (entry for entry in staged.iterdir() if entry.is_file()),
            key=lambda entry: entry.stat().st_mtime,
            reverse=True,
        )
        if not candidates:
            return
        source = candidates[0]
        target = f"{WORK_DIR}/upload{source.suffix.lower()}"
        self._must(self._docker(["cp", str(source), f"{container}:{target}"], timeout=300),
                   "Copying the resume into the container")
        self._must(self._docker(["exec", "--user", "0:0", container, "chown", AGENT_USER, target]),
                   "Fixing resume ownership")
        self._run_module(container, [
            "read-resume", "--file", target, "--output", f"{WORK_DIR}/upload.json",
        ], 300)
        result = self._read_from(container, f"{WORK_DIR}/upload.json")
        if result.get("error"):
            raise RuntimeError(result["error"])
        markdown = (result.get("markdown") or "").strip()
        if not markdown:
            raise RuntimeError(f"No text could be read out of {filename}.")
        # The profile table is the owner's to write; this one column is the
        # exception, through a definer function that checks we serve the runtime.
        bridge.rest("rpc/set_job_hunt_resume_text", method="POST", payload={
            "target_runtime_id": profile["runtime_id"],
            "target_user_id": profile["user_id"],
            "resume_markdown": markdown[:200000],
        })
        profile["base_resume_markdown"] = markdown
        # Converted once: leaving the upload around would re-convert it every
        # run and silently overwrite edits made in Setup.
        source.unlink(missing_ok=True)

    def discover(self, bridge: Any, row: dict, profile: dict, counts: dict) -> None:
        boards = bridge.rest("job_hunt_sources", query=[
            ("select", "id,ats_vendor,board_slug,company_name,enabled"),
            ("user_id", f"eq.{row['user_id']}"),
            ("enabled", "is.true"),
        ]) or []
        criteria = matching.Criteria.from_row(profile.get("criteria"))
        seen = self._known_hashes(bridge, row["user_id"])

        for board in boards:
            try:
                postings = sources.fetch(board["ats_vendor"], board["board_slug"])
                error = None
            except sources.SourceError as failure:
                postings, error = [], str(failure)
            except Exception as failure:  # noqa: BLE001 - one bad board is not a failed run
                postings, error = [], f"The board could not be read: {_short(str(failure), 200)}"

            bridge.rest("job_hunt_sources", method="PATCH",
                        query=[("id", f"eq.{board['id']}")],
                        payload={"last_checked_at": iso_now(), "last_error": error,
                                 "updated_at": iso_now()},
                        prefer="return=minimal")
            if error:
                self._event(bridge, row, None, "board_failed",
                            f"{board.get('company_name') or board['board_slug']}: {error}")
                continue

            for posting in postings:
                digest = matching.url_hash(posting.url)
                if digest in seen:
                    continue
                seen.add(digest)
                counts["discovered"] = counts.get("discovered", 0) + 1
                skip = matching.screen(posting, criteria)
                if posting.ats_vendor == "smartrecruiters" and not skip:
                    posting = sources.hydrate_smartrecruiters(posting)
                self._record_posting(bridge, row, board, posting, digest, skip, counts)

    def _known_hashes(self, bridge: Any, user_id: str) -> set[str]:
        hashes: set[str] = set()
        offset = 0
        while True:
            page = bridge.rest("job_hunt_postings", query=[
                ("select", "url_hash"),
                ("user_id", f"eq.{user_id}"),
                ("order", "discovered_at.desc"),
                ("offset", str(offset)),
                ("limit", "1000"),
            ]) or []
            hashes.update(entry["url_hash"] for entry in page if entry.get("url_hash"))
            if len(page) < 1000:
                return hashes
            offset += 1000

    def _record_posting(self, bridge: Any, row: dict, board: dict, posting,
                        digest: str, skip: str | None, counts: dict) -> None:
        created = bridge.rest("job_hunt_postings", method="POST", payload={
            "organization_id": row["organization_id"],
            "user_id": row["user_id"],
            "runtime_id": row["runtime_id"],
            "source_id": board["id"],
            "ats_vendor": posting.ats_vendor,
            "external_id": posting.external_id,
            "url": posting.url,
            "url_hash": digest,
            "apply_url": posting.apply_url,
            "apply_email": posting.apply_email,
            "company": posting.company,
            "title": posting.title,
            "location": posting.location,
            "compensation": posting.compensation,
            "jd_text": posting.jd_text,
            "posted_at": posting.posted_at,
        }, prefer="return=representation")
        if not created:
            return
        posting_id = created[0]["id"]
        application = bridge.rest("job_hunt_applications", method="POST", payload={
            "organization_id": row["organization_id"],
            "user_id": row["user_id"],
            "runtime_id": row["runtime_id"],
            "posting_id": posting_id,
            "status": "skipped" if skip else "discovered",
            "skip_reason": skip,
        }, prefer="return=representation")
        if skip:
            counts["skipped"] = counts.get("skipped", 0) + 1
            if application:
                self._event(bridge, row, application[0]["id"], "skipped", skip)

    def judge(self, bridge: Any, row: dict, profile: dict, container: str, counts: dict) -> None:
        pending = bridge.rest("job_hunt_applications", query=[
            ("select", f"id,posting_id,job_hunt_postings({POSTING_COLUMNS})"),
            ("user_id", f"eq.{row['user_id']}"),
            ("status", "eq.discovered"),
            ("order", "created_at.asc"),
            ("limit", str(MAX_JUDGED_PER_RUN)),
        ]) or []
        if not pending:
            return
        base_resume = (profile.get("base_resume_markdown") or "").strip()
        if not base_resume:
            raise RuntimeError("Add your resume in Setup — there is nothing to score against.")

        candidates = []
        by_application = {}
        for entry in pending:
            posting = entry.get("job_hunt_postings") or {}
            candidates.append({
                "id": entry["id"],
                "company": posting.get("company"),
                "title": posting.get("title"),
                "location": posting.get("location"),
                "jd_text": posting.get("jd_text"),
            })
            by_application[entry["id"]] = posting

        job_dir = f"{WORK_DIR}/{row['id']}"
        self._must(self._docker(["exec", "--user", "0:0", container, "mkdir", "-p", job_dir]),
                   "Preparing the run directory")
        self._must(self._docker(["exec", "--user", "0:0", container, "chown", AGENT_USER, job_dir]),
                   "Fixing run directory ownership")
        self._write_into(container, f"{job_dir}/judge-input.json", {
            "base_resume": base_resume,
            "candidates": candidates,
            "score_threshold": profile.get("score_threshold") or 70,
            "cover_letter_notes": profile.get("cover_letter_notes"),
        })
        self._run_module(container, [
            "--engine", self.engine, "judge",
            "--input", f"{job_dir}/judge-input.json",
            "--output", f"{job_dir}/judge-output.json",
            "--progress", f"{job_dir}/progress.json",
        ], JUDGE_TIMEOUT)

        threshold = int(profile.get("score_threshold") or 70)
        for verdict in self._read_from(container, f"{job_dir}/judge-output.json").get("verdicts", []):
            application_id = verdict.get("posting_id")
            if not application_id or application_id not in by_application:
                continue
            counts["scored"] = counts.get("scored", 0) + 1
            score = int(verdict.get("score") or 0)
            patch = {"match_score": score, "score_rationale": verdict.get("rationale")}
            if verdict.get("resume_markdown"):
                patch.update({
                    "status": "ready",
                    "tailored_resume_markdown": verdict["resume_markdown"],
                    "cover_letter": verdict.get("cover_letter"),
                })
                counts["tailored"] = counts.get("tailored", 0) + 1
            elif score < threshold:
                patch.update({
                    "status": "skipped",
                    "skip_reason": f"Scored {score}, below your {threshold} threshold.",
                })
                counts["skipped"] = counts.get("skipped", 0) + 1
            else:
                patch.update({"status": "failed", "error": verdict.get("error") or "Tailoring produced nothing."})
                counts["failed"] = counts.get("failed", 0) + 1
            self._patch_application(bridge, application_id, patch)
            self._event(bridge, row, application_id, "scored",
                        f"Scored {score}. {_short(verdict.get('rationale'), 400)}",
                        {"score": score})

    def apply_stage(self, bridge: Any, row: dict, profile: dict, container: str,
                    installation_id: str | None, counts: dict) -> None:
        ready = bridge.rest("job_hunt_applications", query=[
            ("select", f"id,status,match_score,tailored_resume_markdown,cover_letter,"
                       f"job_hunt_postings({POSTING_COLUMNS})"),
            ("user_id", f"eq.{row['user_id']}"),
            ("status", "eq.ready"),
            ("order", "match_score.desc"),
            ("limit", str(MAX_APPLIED_PER_RUN)),
        ]) or []
        if not ready:
            return

        history = bridge.rest("job_hunt_applications", query=[
            ("select", f"applied_at,job_hunt_postings(company,title)"),
            ("user_id", f"eq.{row['user_id']}"),
            ("applied_at", "not.is.null"),
            ("order", "applied_at.desc"),
            ("limit", "500"),
        ]) or []
        limits = guardrails.Limits.from_profile(profile)
        sent_today = guardrails.sent_since(history)
        already = guardrails.applied_title_keys(history)
        per_company: dict[str, int] = {}
        runner = None

        for entry in ready:
            posting = entry.get("job_hunt_postings") or {}
            company = (posting.get("company") or "").lower()
            reason = guardrails.blocked_reason(
                limits=limits,
                application=entry,
                posting=posting,
                sent_today=sent_today,
                sent_this_run_to_company=per_company.get(company, 0),
                already_applied_titles=already,
                dry_run=bool(row.get("dry_run")),
            )
            if reason:
                self._patch_application(bridge, entry["id"], {"skip_reason": reason})
                self._event(bridge, row, entry["id"], "held", reason)
                continue

            if guardrails.channel(posting) == "email":
                self._draft_email(bridge, row, profile, container, entry, posting, counts)
                continue

            if not installation_id:
                message = (
                    "Job Hunt has no browser-enabled agent to apply with. "
                    "Run ensure-job-hunt.py for this runtime."
                )
                self._patch_application(bridge, entry["id"], {"status": "failed", "error": message})
                self._event(bridge, row, entry["id"], "failed", message)
                counts["failed"] = counts.get("failed", 0) + 1
                continue

            if runner is None:
                runner = browser_module.BrowserRunner(bridge, row["runtime_id"], installation_id)
            if self._submit_form(bridge, row, profile, container, runner, entry, posting, counts):
                sent_today += 1
                per_company[company] = per_company.get(company, 0) + 1
                already.add(f"{company}::{(posting.get('title') or '').strip().lower()}")

    def _render_resume(self, container: str, run_id: str, application_id: str,
                       markdown: str, filename: str) -> dict:
        job_dir = f"{WORK_DIR}/{run_id}"
        self._write_into(container, f"{job_dir}/{application_id}-resume.json",
                         {"markdown": markdown, "filename": filename})
        self._run_module(container, [
            "render-resume",
            "--input", f"{job_dir}/{application_id}-resume.json",
            "--output", f"{job_dir}/{application_id}-resume.pdf",
            "--base64-output", f"{job_dir}/{application_id}-resume.b64.json",
        ], 300)
        return self._read_from(container, f"{job_dir}/{application_id}-resume.b64.json")

    def _submit_form(self, bridge: Any, row: dict, profile: dict, container: str,
                     runner, entry: dict, posting: dict, counts: dict) -> bool:
        application_id = entry["id"]
        apply_url = posting.get("apply_url") or posting.get("url")
        self._patch_application(bridge, application_id, {"status": "applying"})
        session = None
        try:
            resume_file = self._render_resume(
                container, row["id"], application_id,
                entry["tailored_resume_markdown"],
                _resume_filename(profile, posting),
            )
            session = runner.open(apply_url, f"Apply: {posting.get('title', 'role')}")
            runner.navigate(session, apply_url)
            html = runner.form_html(session)

            job_dir = f"{WORK_DIR}/{row['id']}"
            self._write_into(container, f"{job_dir}/{application_id}-form.json", {
                "html": html,
                "ats_vendor": posting.get("ats_vendor"),
                "profile": {
                    "full_name": profile.get("full_name"),
                    "contact_email": profile.get("contact_email"),
                    "contact_phone": profile.get("contact_phone"),
                    "answer_bank": profile.get("answer_bank") or {},
                },
            })
            self._run_module(container, [
                "--engine", self.engine, "plan-form",
                "--input", f"{job_dir}/{application_id}-form.json",
                "--output", f"{job_dir}/{application_id}-plan.json",
            ], FORM_TIMEOUT)
            plan = self._read_from(container, f"{job_dir}/{application_id}-plan.json")
            if plan.get("error"):
                raise RuntimeError(plan["error"])

            blocking = plan.get("blocking") or []
            if blocking:
                # Stopping here is the point: an application filled in with a
                # guess is worse than one that did not go out.
                message = (
                    "The form asks something with no answer on file: "
                    + "; ".join(str(item) for item in blocking[:3])
                    + ". Add it under Setup and the next run will finish this one."
                )
                self._patch_application(bridge, application_id, {"status": "failed", "error": message})
                self._event(bridge, row, application_id, "needs_answer", message,
                            {"questions": blocking[:10]})
                counts["failed"] = counts.get("failed", 0) + 1
                return False

            filled = runner.run_plan(session, plan["steps"], {"resume": resume_file})
            if not plan.get("submit_selector"):
                raise RuntimeError("The submit button could not be found on the form.")
            runner.act(session, "click", {"selector": plan["submit_selector"]})
            runner.act(session, "wait", {"ms": 5000})
            shot = runner.screenshot(session)

            self._patch_application(bridge, application_id, {
                "status": "applied",
                "applied_at": iso_now(),
                "applied_via": "ats_form",
                "error": None,
                "skip_reason": None,
                "evidence": {
                    "browser_session_id": session.id,
                    "apply_url": apply_url,
                    "confirmation_screenshot_bytes": str(shot.get("bytes") or ""),
                    "fields_filled": str(len(filled)),
                },
                "follow_up_at": followup_module.next_follow_up(
                    applied_at=iso_now(),
                    follow_up_count=0,
                    after_days=int(profile.get("follow_up_after_days") or 7),
                    max_follow_ups=int(profile.get("max_follow_ups") or 2),
                ),
            })
            counts["applied"] = counts.get("applied", 0) + 1
            self._event(bridge, row, application_id, "applied",
                        f"Submitted the application form and captured the confirmation screen "
                        f"({len(filled)} fields filled).",
                        {"fields": filled[:20]})
            return True
        except Exception as error:  # noqa: BLE001 - one failed application, not a failed run
            message = _short(str(error), 1800)
            self._patch_application(bridge, application_id, {"status": "failed", "error": message})
            self._event(bridge, row, application_id, "failed", message)
            counts["failed"] = counts.get("failed", 0) + 1
            return False
        finally:
            if session is not None:
                runner.close(session)

    def _draft_email(self, bridge: Any, row: dict, profile: dict, container: str,
                     entry: dict, posting: dict, counts: dict) -> None:
        """Email-only postings stop one click short of sent, and say why."""
        account = self._gmail_account(bridge, row["user_id"])
        if not account:
            message = "This posting only takes email, and no Gmail account is connected."
            self._patch_application(bridge, entry["id"], {"skip_reason": message})
            self._event(bridge, row, entry["id"], "held", message)
            return
        applicant = {"full_name": profile.get("full_name")}
        mailer = mail_module.Mailer(self._composio_runner(container), account)
        try:
            draft_id = mailer.draft(
                to=posting["apply_email"],
                subject=guardrails.email_subject(posting, applicant),
                body=guardrails.email_body(posting, applicant, entry.get("cover_letter")),
            )
        except mail_module.MailError as error:
            self._patch_application(bridge, entry["id"], {"status": "failed", "error": _short(str(error))})
            self._event(bridge, row, entry["id"], "failed", str(error))
            counts["failed"] = counts.get("failed", 0) + 1
            return
        self._patch_application(bridge, entry["id"], {
            "skip_reason": mail_module.DRAFT_NOTICE,
            "evidence": {"gmail_draft_id": draft_id or ""},
        })
        self._event(bridge, row, entry["id"], "drafted", mail_module.DRAFT_NOTICE,
                    {"draft_id": draft_id})
        counts["drafted"] = counts.get("drafted", 0) + 1

    def _gmail_account(self, bridge: Any, user_id: str) -> str | None:
        try:
            rows = bridge.rest("personal_composio_accounts", query=[
                ("select", "connected_account_id"),
                ("user_id", f"eq.{user_id}"),
                ("toolkit_slug", "eq.gmail"),
                ("status", "eq.active"),
                ("limit", "1"),
            ])
        except Exception:  # noqa: BLE001
            return None
        return rows[0]["connected_account_id"] if rows else None

    def follow_up(self, bridge: Any, row: dict, profile: dict, container: str, counts: dict) -> None:
        """Read replies and move cards; draft a nudge where one is due.

        Reading is the automatic half — GMAIL_FETCH_EMAILS needs no approval —
        and it is the half that matters, because it is what keeps the board
        honest about where each application actually stands.
        """
        account = self._gmail_account(bridge, row["user_id"])
        if not account:
            return
        outstanding = bridge.rest("job_hunt_applications", query=[
            ("select", f"id,status,applied_at,follow_up_at,follow_up_count,last_reply_at,"
                       f"job_hunt_postings(company,title,apply_email)"),
            ("user_id", f"eq.{row['user_id']}"),
            ("status", "in.(applied,acknowledged,screening,interview)"),
            ("order", "applied_at.desc"),
            ("limit", "100"),
        ]) or []
        if not outstanding:
            return
        mailer = mail_module.Mailer(self._composio_runner(container), account)

        for entry in outstanding:
            posting = entry.get("job_hunt_postings") or {}
            company = posting.get("company")
            if not company:
                continue
            try:
                messages = mailer.replies(mail_module.reply_query(company))
            except mail_module.MailError:
                continue
            for message in messages:
                subject, body = mail_module.message_text(message)
                status = followup_module.classify(subject, body)
                if not status or status == entry["status"]:
                    continue
                self._patch_application(bridge, entry["id"], {
                    "status": status,
                    "last_reply_at": iso_now(),
                    "follow_up_at": None,
                })
                counts["replies"] = counts.get("replies", 0) + 1
                self._event(bridge, row, entry["id"], "reply",
                            f"{company} replied: moved to {status}.", {"subject": _short(subject, 200)})
                break
            else:
                self._maybe_nudge(bridge, row, profile, mailer, entry, posting, counts)

    def _maybe_nudge(self, bridge: Any, row: dict, profile: dict, mailer,
                     entry: dict, posting: dict, counts: dict) -> None:
        if not followup_module.due(entry.get("follow_up_at")):
            return
        address = posting.get("apply_email")
        if not address:
            # Nothing to nudge: an ATS submission has no reply address, so the
            # card simply waits for the reply reader.
            self._patch_application(bridge, entry["id"], {"follow_up_at": None})
            return
        attempt = int(entry.get("follow_up_count") or 0) + 1
        try:
            mailer.draft(
                to=address,
                subject=f"Following up: {posting.get('title', 'my application')}",
                body=followup_module.nudge_body(posting, {"full_name": profile.get("full_name")}, attempt),
            )
        except mail_module.MailError:
            return
        self._patch_application(bridge, entry["id"], {
            "follow_up_count": attempt,
            "follow_up_at": followup_module.next_follow_up(
                applied_at=entry.get("applied_at"),
                follow_up_count=attempt,
                after_days=int(profile.get("follow_up_after_days") or 7),
                max_follow_ups=int(profile.get("max_follow_ups") or 2),
            ),
        })
        counts["nudges"] = counts.get("nudges", 0) + 1
        self._event(bridge, row, entry["id"], "nudge_drafted",
                    "A follow-up is drafted in Gmail, waiting for you to send it.")

    # ------------------------------------------------------------------ driver

    def process(self, bridge: Any, runtime: Any, row: dict) -> None:
        counts: dict[str, int] = {}
        try:
            profiles = bridge.rest("job_hunt_profiles", query=[
                ("select", PROFILE_COLUMNS), ("user_id", f"eq.{row['user_id']}"), ("limit", "1"),
            ])
            if not profiles:
                raise RuntimeError("Open Job Hunt and save your setup before running it.")
            profile = profiles[0]
            container = self._container(runtime, row)
            self._install_package(container)
            installation_id = self._browser_installation(bridge, row["runtime_id"])

            self._patch_run(bridge, row["id"], {"stage": "discover"})
            self.convert_staged_resume(bridge, container, profile)
            self.discover(bridge, row, profile, counts)

            self._patch_run(bridge, row["id"], {"stage": "score", "counts": counts})
            self.judge(bridge, row, profile, container, counts)

            self._patch_run(bridge, row["id"], {"stage": "apply", "counts": counts})
            self.apply_stage(bridge, row, profile, container, installation_id, counts)

            self._patch_run(bridge, row["id"], {"stage": "follow_up", "counts": counts})
            self.follow_up(bridge, row, profile, container, counts)

            self._patch_run(bridge, row["id"], {
                "stage": "finished", "status": "done", "counts": counts,
                "finished_at": iso_now(),
            })
        except Exception as error:  # noqa: BLE001 - the row carries the failure
            self._patch_run(bridge, row["id"], {
                "status": "failed", "counts": counts,
                "error": _short(str(error), 1800), "finished_at": iso_now(),
            })

    def _browser_installation(self, bridge: Any, runtime_id: str) -> str | None:
        """The agent installation Job Hunt applies as.

        Applying drives a browser under a policy — the ATS domain allowlist and
        the level-3 ceiling that permits a file upload — and a policy hangs off
        an installation. `ensure-job-hunt.py` creates both; this only finds it.
        The slug lives on the definition, not the installation.
        """
        # Browser RPCs authorize through registrar standing, which the worker
        # claims for the runtimes it serves. Idempotent, and cheap enough to
        # re-assert rather than track.
        try:
            bridge.rest("rpc/grant_runtime_worker_registrar", method="POST",
                        payload={"target_runtime_id": runtime_id})
        except Exception as error:  # noqa: BLE001 - absent on older schemas
            print(f"job_hunt_registrar_grant_skipped {type(error).__name__}", flush=True)
        try:
            rows = bridge.rest("agent_installations", query=[
                ("select", "id,agent_definitions!inner(slug)"),
                ("runtime_id", f"eq.{runtime_id}"),
                ("agent_definitions.slug", f"like.{JOB_HUNT_SLUG}*"),
                ("limit", "1"),
            ])
        except Exception:  # noqa: BLE001
            return None
        return rows[0]["id"] if rows else None

    def tick(self, bridge: Any, runtime: Any) -> bool:
        """One poll: schedule the day's run if needed, then drive one row."""
        self.ensure_daily_runs(bridge)
        row = self.claim(bridge)
        if row is None:
            return False
        self.process(bridge, runtime, row)
        return True


def _resume_filename(profile: dict, posting: dict) -> str:
    """A file name the person on the other end can file: their name and the
    company, not "resume(3).pdf"."""
    def slug(value: str | None) -> str:
        return "".join(char for char in (value or "") if char.isalnum() or char in " -").strip().replace(" ", "-")

    name = slug(profile.get("full_name")) or "resume"
    company = slug(posting.get("company"))
    return f"{name}-{company}.pdf"[:120] if company else f"{name}.pdf"[:120]


def encode_file(path: pathlib.Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")
