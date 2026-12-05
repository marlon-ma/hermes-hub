"""Bootstrap the Brain: mine existing corpora into the Learning Inbox.

Honest v1 shape (recorded in the coverage status): the worker does NOT run an
LLM itself — the company runtime already holds the corpora (Slack FTS,
Intercom read tools, the Hawala replica) and its own Kanban dispatcher, so
mining is *delegated* to it and the drafts are *collected* back:

  1. An operator's ``company_config_jobs`` row (operation 'test', request kind
     'brain_bootstrap') is handled by :meth:`BrainBootstrapMiner.process` —
     it validates the request, creates a Kanban task inside the company
     runtime instructing Saad to write draft files under
     ``/opt/data/.hub/bootstrap-drafts/<job_id>/``, and completes the job with
     ``{"status": "delegated"}``. The runtime's own dispatcher does the actual
     mining on its own schedule; the worker never holds a lease open for it.
  2. :meth:`collect_all` (a low-frequency pass on the worker loop) reads any
     draft files out of the container and inserts them as Learning Inbox
     candidates through ``insert_bootstrap_learning_candidate`` — a definer
     RPC that pins ``submitted_by`` to the operator who requested the mining
     job and enforces the hard candidate cap server-side, not just
     prompt-side. Basic secret/email redaction runs here as a backstop before
     any draft leaves the worker.

Candidates land as normal 'submitted' rows tagged source_channel='bootstrap',
so the review console can label them "Machine-drafted" and a human still
approves every one before it can ship in a release.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from typing import Any

COLLECT_INTERVAL_SECONDS = 300.0
DRAFTS_DIR = "/opt/data/.hub/bootstrap-drafts"
ALLOWED_SOURCES = ("slack", "intercom", "notion", "github")
ALLOWED_CAPS = (10, 25, 50)
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_DRAFT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.json$")

# Backstop redaction, mirroring the baseline patterns in
# lib/redaction-patterns.ts. The prompt already forbids PII; this catches the
# shapes an over-eager draft pastes by accident.
_REDACTION_PATTERNS = (
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b", re.IGNORECASE),
    re.compile(r"\b(?:sk|sb|ghp|github_pat|xox[baprs])[_-][A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
)


def redact(content: str) -> tuple[str, int]:
    replacements = 0
    for pattern in _REDACTION_PATTERNS:
        content, count = pattern.subn("[REDACTED]", content)
        replacements += count
    return content, replacements


class BrainBootstrapError(RuntimeError):
    def __init__(self, error_code: str, detail: str) -> None:
        super().__init__(detail)
        self.error_code = error_code


def mining_task_body(job_id: str, request: dict[str, Any]) -> str:
    sources = [s for s in request.get("sources", []) if s in ALLOWED_SOURCES] or ["slack"]
    cap = request.get("max_candidates") if request.get("max_candidates") in ALLOWED_CAPS else 25
    hint = " ".join(str(request.get("topic_hint") or "").split())[:240]
    lines = [
        "Mine our existing corpora for durable company knowledge and draft",
        "Company Brain candidates. This is the brain-bootstrap-miner drive:",
        "",
        f"- Sources to mine: {', '.join(sources)}. Cluster recurring questions",
        "  (messages_fts for Slack history; the Intercom read tools if listed).",
        f"- Draft AT MOST {cap} candidates. Prefer process knowledge over",
        "  incident specifics.",
        f"- For each cluster write one JSON file {DRAFTS_DIR}/{job_id}/<n>.json",
        "  with keys: title (<=160 chars), summary ('why this helps Hawala',",
        "  <=1000 chars), content (a synthesized answer citing which threads",
        "  it came from, <=20000 chars), kind_suggestion (instruction|",
        "  knowledge|workflow|example).",
        "- NEVER include customer PII: replace names, emails, and amounts with",
        "  placeholders.",
        "- Every draft goes to human review before anything ships; write",
        "  drafts, do not publish or announce them anywhere else.",
    ]
    if hint:
        lines.insert(2, f"- Operator topic hint: {hint}")
        lines.insert(3, "")
    return "\n".join(lines)


class BrainBootstrapMiner:
    def __init__(self, clock: Any = time.monotonic) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self._clock = clock
        self._next_collect = 0.0

    # ---------------------------------------------------------------- dispatch

    @staticmethod
    def matches(job: dict[str, Any]) -> bool:
        request = job.get("request") if isinstance(job.get("request"), dict) else {}
        return request.get("kind") == "brain_bootstrap"

    def _exec(self, target: Any, args: list[str], *, user: str = "0:0",
              stdin: str | None = None, timeout: int = 45):
        return subprocess.run(
            [
                self.docker_bin, "exec", "-i", "--user", user,
                "--env", "HERMES_HOME=/opt/data",
                target.container_ref, *args,
            ],
            check=False, capture_output=True, text=True, input=stdin, timeout=timeout,
        )

    def process(self, bridge: Any, runtime: Any, job: dict[str, Any]) -> None:
        """Handle a claimed brain_bootstrap job: delegate mining via Kanban."""
        job_id = str(job.get("id") or "")
        try:
            if not _UUID_RE.match(job_id):
                raise BrainBootstrapError("bootstrap_request_invalid", "invalid job id")
            if job.get("operation") != "test":
                raise BrainBootstrapError("bootstrap_request_invalid", "unsupported operation")
            request = job.get("request") if isinstance(job.get("request"), dict) else {}
            target = runtime.target(job)
            if not target.container_ref:
                raise BrainBootstrapError("bootstrap_no_container", "runtime target has no container")
            prepared = self._exec(
                target, ["sh", "-c", f"mkdir -p '{DRAFTS_DIR}/{job_id}' && chmod 0777 '{DRAFTS_DIR}/{job_id}'"],
            )
            if prepared.returncode != 0:
                raise BrainBootstrapError(
                    "bootstrap_container_write", f"drafts dir: {prepared.stderr[:160]}"
                )
            # Kanban runs as the runtime user (10000), same as TaskOpRunner;
            # `--` keeps user text from ever parsing as a flag.
            created = self._exec(
                target,
                [
                    "hermes", "kanban", "create",
                    "--body", mining_task_body(job_id, request),
                    "--idempotency-key", job_id, "--json", "--",
                    "Bootstrap the Company Brain: draft learning candidates",
                ],
                user="10000:10000",
                timeout=60,
            )
            if created.returncode != 0:
                stderr = (created.stderr or "").strip().splitlines()
                raise BrainBootstrapError(
                    "bootstrap_task_create", (stderr[-1] if stderr else "kanban create failed")[:200]
                )
            try:
                task_id = (json.loads(created.stdout or "{}") or {}).get("id")
            except json.JSONDecodeError:
                task_id = None
            bridge.finish_company_config(
                job,
                result={
                    "schema_version": 1,
                    "kind": "brain_bootstrap",
                    "status": "delegated",
                    "batch_id": job_id,
                    "task_id": str(task_id)[:128] if task_id else None,
                },
            )
        except BaseException as error:
            code = error.error_code if isinstance(error, BrainBootstrapError) else "bootstrap_failed"
            try:
                bridge.finish_company_config(job, error_code=code)
            except BaseException:
                pass
            detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:240]
            print(
                f"brain_bootstrap_job={job_id} status=failed code={code} "
                f"type={type(error).__name__} detail={detail}",
                flush=True,
            )

    # ----------------------------------------------------------------- collect

    def due(self) -> bool:
        return self._clock() >= self._next_collect

    def _list_batches(self, target: Any) -> list[str]:
        completed = self._exec(target, ["sh", "-c", f"ls {DRAFTS_DIR} 2>/dev/null || true"])
        return [
            line.strip() for line in completed.stdout.splitlines()
            if _UUID_RE.match(line.strip())
        ] if completed.returncode == 0 else []

    def _list_drafts(self, target: Any, batch: str) -> list[str]:
        completed = self._exec(
            target, ["sh", "-c", f"ls {DRAFTS_DIR}/{batch} 2>/dev/null || true"]
        )
        if completed.returncode != 0:
            return []
        return sorted(
            line.strip() for line in completed.stdout.splitlines()
            if _DRAFT_NAME_RE.match(line.strip())
        )

    def _read_draft(self, target: Any, batch: str, name: str) -> dict[str, Any] | None:
        completed = self._exec(target, ["cat", f"{DRAFTS_DIR}/{batch}/{name}"])
        if completed.returncode != 0:
            return None
        try:
            payload = json.loads(completed.stdout)
        except json.JSONDecodeError:
            return None
        return payload if isinstance(payload, dict) else None

    def _insert(self, bridge: Any, batch: str, draft: dict[str, Any]) -> str:
        """Insert one draft. Returns 'inserted', 'duplicate', or raises."""
        title = " ".join(str(draft.get("title") or "").split())[:160]
        summary = " ".join(str(draft.get("summary") or "").split())[:1000]
        content = str(draft.get("content") or "")[:20000]
        if not title or not summary.strip() or not content.strip():
            raise BrainBootstrapError("bootstrap_draft_invalid", "draft missing fields")
        # Redact all three free-text fields, not just `content` — the RPC
        # derives `sensitive_data_detected` purely from whether
        # target_replacements > 0 (20260807140200:93), and a customer email
        # or `sk-live-…` in the TITLE or SUMMARY must not land unredacted AND
        # unflagged in the company-wide Learning Inbox.
        title, title_replacements = redact(title)
        summary, summary_replacements = redact(summary)
        content, content_replacements = redact(content)
        replacements = title_replacements + summary_replacements + content_replacements
        inserted = bridge.rest(
            "rpc/insert_bootstrap_learning_candidate",
            method="POST",
            payload={
                "target_job_id": batch,
                "target_title": title,
                "target_summary": summary,
                "target_content": content,
                "target_replacements": replacements,
            },
        )
        return "inserted" if inserted else "duplicate"

    def collect_all(self, bridge: Any, runtime: Any) -> dict[str, int]:
        """Sweep finished draft files into the Learning Inbox."""
        self._next_collect = self._clock() + COLLECT_INTERVAL_SECONDS
        totals = {"inserted": 0, "skipped_duplicates": 0, "failed": 0}
        for target in runtime.targets.values():
            if not target.container_ref or getattr(target, "workspace_mode", "") != "company":
                continue
            try:
                for batch in self._list_batches(target):
                    for name in self._list_drafts(target, batch):
                        draft = self._read_draft(target, batch, name)
                        outcome = "failed"
                        if draft is not None:
                            try:
                                outcome = self._insert(bridge, batch, draft)
                            except Exception as error:  # noqa: BLE001
                                status = getattr(error, "status", None)
                                if status == 404:
                                    # Migration not applied yet; leave drafts.
                                    return totals
                                detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:160]
                                print(
                                    f"bootstrap_draft_failed batch={batch[:8]} draft={name} "
                                    f"type={type(error).__name__} detail={detail}",
                                    flush=True,
                                )
                        if outcome == "inserted":
                            totals["inserted"] += 1
                        elif outcome == "duplicate":
                            totals["skipped_duplicates"] += 1
                        else:
                            totals["failed"] += 1
                        # Collected or rejected, the file's job is done; a
                        # capped-out batch also drains here so the runtime
                        # never re-reads stale drafts.
                        self._exec(target, ["rm", "-f", f"{DRAFTS_DIR}/{batch}/{name}"])
                    self._exec(target, ["sh", "-c", f"rmdir '{DRAFTS_DIR}/{batch}' 2>/dev/null || true"])
            except BaseException as error:
                print(
                    f"bootstrap_collect_failed runtime={target.runtime_id} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
        if totals["inserted"] or totals["skipped_duplicates"] or totals["failed"]:
            print(
                "bootstrap_collected "
                f"inserted={totals['inserted']} duplicates={totals['skipped_duplicates']} "
                f"failed={totals['failed']}",
                flush=True,
            )
        return totals
