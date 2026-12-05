#!/usr/bin/env python3
"""Outbound-only Supabase job bridge for a private Hermes Runtime."""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.server
import json
import os
import pathlib
import random
import re
import signal
import socket
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime, timedelta
from typing import Any

import yaml

from apply_brain_release import BrainReleaseApplier, BrainReleaseError
from brain_bootstrap import BrainBootstrapMiner
from cron_output_collector import CronOutputCollector
from error_reporter import capture_exception
from bot_identity_sync import BotIdentitySync
from learning_proposal_sync import LearningProposalSync
from peer_message_relay import PeerMessageRelay
import copy
from native_scope import ProfileScope, BoardScope, PIN_DIRECTORY_SCRIPT
from native_execution_history import execution_command
from profile_multiplex_sync import ProfileMultiplexSync
from model_usage_rollup import ModelUsageRollup
from personal_ops import PersonalMirror, PersonalOps, TriggerFireRelay
from personal_export import PersonalExporter
from personal_import_job import DATA_DIR as PERSONAL_IMPORT_DATA_DIR
from personal_import_job import HUB_DIR as PERSONAL_IMPORT_HUB_DIR
from personal_import_job import PersonalImportJobHandler
from job_hunt_job import JobHuntRunHandler
from personal_notifier import DELIVERY_INTERVAL_SECONDS, PersonalNotifier
from personal_offboarding import PersonalOffboarder
from refresh_company_base import CompanyBaseRefresher
from runtime_insights_sync import RuntimeInsightsSync
from slack_format import (
    KANBAN_NOTIFY_SESSION_PREFIX,
    SLACK_PERMANENT_ERRORS,
    chunk_mrkdwn,
    hub_base,
    markdown_to_mrkdwn,
)

# Scheduled runs are hourly at best, so this only has to be well under the
# interval a person would notice. It stays off the hot job-claim path.
CRON_COLLECT_INTERVAL_SECONDS = 60.0


def now() -> datetime:
    return datetime.now(UTC)


def iso(value: datetime | None = None) -> str:
    return (value or now()).isoformat().replace("+00:00", "Z")


def required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


def sd_notify(state: str) -> None:
    """Best-effort systemd notification over NOTIFY_SOCKET.

    A no-op when NOTIFY_SOCKET is unset, so --once/local runs are unaffected.
    Used for the Type=notify watchdog: READY=1 once the bridge is live, then
    WATCHDOG=1 at the top of every main-loop iteration. Kept to stdlib per the
    PyYAML-only dependency rule -- no sdnotify package.
    """
    address = os.environ.get("NOTIFY_SOCKET", "")
    if not address:
        return
    # An address that starts with '@' selects the abstract namespace, which the
    # kernel represents with a leading NUL byte.
    if address.startswith("@"):
        address = "\0" + address[1:]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.sendto(state.encode(), address)
    except OSError:
        pass


# ops_notify posts operational alarms to a private #saad-ops Slack channel using
# the bot token the app already holds. It is deliberately dumb: at most one
# message per code per OPS_NOTIFY_INTERVAL, fire-and-forget, and a total no-op
# when OPS_SLACK_CHANNEL_ID is unset (same gating pattern as the Slack rail).
OPS_NOTIFY_INTERVAL = 900.0
_ops_notify_last: dict[str, float] = {}


def ops_notify(code: str, detail: str) -> None:
    try:
        channel = os.environ.get("OPS_SLACK_CHANNEL_ID", "").strip()
        token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
        if not channel or not token:
            return
        moment = time.monotonic()
        last = _ops_notify_last.get(code)
        if last is not None and moment - last < OPS_NOTIFY_INTERVAL:
            return
        # Record the send before posting so a Slack outage can't defeat the
        # dedupe (an alert about Slack being down must not itself loop).
        _ops_notify_last[code] = moment
        safe_detail = re.sub(r"[^\x20-\x7e]", "?", detail)[:200]
        json_request(
            "https://slack.com/api/chat.postMessage",
            method="POST",
            headers={"Authorization": f"Bearer {token}"},
            payload={"channel": channel, "text": f"[saad-ops] {code} · {safe_detail}"},
            timeout=10,
        )
    except BaseException:
        pass


class HttpFailure(RuntimeError):
    def __init__(self, status: int, message: str = "Request failed") -> None:
        super().__init__(f"{message} ({status})")
        self.status = status


class StreamDeadlineExceeded(RuntimeError):
    """A chat stream went idle for too long and the worker abandoned it."""


# A single chat turn used to be bounded by a wall-clock deadline (240s, then
# 600s) — and that wall clock is exactly what cut legitimate long agent tasks
# off mid-stream: agent building and browser multi-step work both ran past it.
# The upstream project hit the same wall (NousResearch/hermes-agent #3120,
# RELEASE v0.8.0) and moved to *inactivity-based* timeouts: a stream keeps
# running as long as frames keep arriving, only a silent one dies.
#
# Two guards share the same idle window:
#   * urlopen(timeout=idle) bounds one socket read — a fully silent stream
#     (no bytes at all) dies after the window.
#   * frames() raises StreamDeadlineExceeded when no *completed SSE frame*
#     arrives for the window, even though bytes keep flowing. Keepalive
#     comments and partial lines keep the socket alive but are NOT activity:
#     on 2026-08-06 a runtime spun at 95% CPU emitting keepalives and held
#     this single-threaded loop for 13 minutes, blocking Slack delivery for
#     every user. Completed frames (assistant.delta, tool.*, completed) are
#     the signal that the turn is actually doing something.
#
# A talkative turn is therefore unbounded by time: process_job renews the
# job's lease under the stream, so the row stays ours however long the work
# takes. The remaining cap is deliberate: systemd TimeoutStopSec on deploy
# restarts, which waits 10 minutes for an in-flight turn before SIGKILL.
RUNTIME_STREAM_IDLE_SECONDS = 300.0


def runtime_stream_idle() -> float:
    """Seconds a chat stream may go without a completed frame before the worker
    abandons it. Env override; the pre-rework name still works as an alias."""
    raw = os.environ.get("HERMES_RUNTIME_STREAM_IDLE_SECONDS", "").strip()
    if not raw:
        raw = os.environ.get("HERMES_RUNTIME_STREAM_DEADLINE_SECONDS", "").strip()
    if not raw:
        return RUNTIME_STREAM_IDLE_SECONDS
    try:
        value = float(raw)
    except ValueError:
        return RUNTIME_STREAM_IDLE_SECONDS
    # An idle window beyond an hour is almost certainly a misconfiguration;
    # keep it large but finite so a silent stream can never park the worker
    # for a whole shift.
    return min(max(value, 5.0), 3600.0)


# While a turn is active we extend the claim lease under it. The lease is the
# recovery clock for worker restarts (reap_expired_jobs fails rows whose lease
# ran out), so an unbounded stream must keep it from expiring or a mid-stream
# restart would record worker_timeout on work that was actually progressing.
# 4 minutes is comfortably inside the 15-minute lease.
RUNTIME_LEASE_RENEW_INTERVAL_SECONDS = 240.0


# Kanban is a durable board inside each runtime home and is the only record of
# agent execution that survives a restart. It has no HTTP read surface in a
# headless runtime — `/api/plugins/kanban/board` 404s because the Kanban API
# ships with the desktop app — so the Hub cannot read it directly. The worker
# already has docker access, so it mirrors the board into Supabase instead.
KANBAN_SYNC_INTERVAL_SECONDS = 60.0
# While any card is running or queued (or a Hub tab is waiting on
# /v1/changes), the guardian re-reads the board this often instead. A light
# pass is one `kanban list` plus two read-only SQLite queries; the 12
# `kanban show` calls of the run sync stay on the 60s cadence.
KANBAN_SYNC_BUSY_INTERVAL_SECONDS = float(os.environ.get("HERMES_KANBAN_BUSY_INTERVAL_SECONDS", "12"))
# Longest a /v1/changes long-poll waits before answering "nothing new".
KANBAN_CHANGES_MAX_WAIT_SECONDS = 25.0
# How often the background op thread polls the queue. Claiming is atomic
# (PATCH guarded on status=queued AND claimed_by IS NULL), so a slow poll is
# only latency, never a lost op.
TASK_OP_POLL_SECONDS = 2.0
# Loopback port the Hub uses to read boards/cards live from this worker.
KANBAN_BRIDGE_PORT = int(os.environ.get("HERMES_KANBAN_BRIDGE_PORT", "8788"))
# Serialize host-side kanban CLI access: concurrent docker execs against the
# same SQLite board made the CLI busy-loop at ~98% CPU (2026-08-08) and
# starved the bridge. One at a time from this worker; the in-container
# dispatcher stays the only concurrent writer and SQLite's busy timeout
# covers that.
KANBAN_CLI_LOCK = threading.Lock()
KANBAN_MAX_TASKS = 2000
# The approval bridge runs more often than the board: a proposal should surface
# in the Hub, and an owner's decision should reach the agent, within seconds.
APPROVAL_SYNC_INTERVAL_SECONDS = 2.0
APPROVAL_NOTIFY_INTERVAL_SECONDS = 10.0
# Files the tool gateway writes as root in /opt/data/.hub/proposals. The worker
# reads/writes them as root (--user 0:0) because a 0600 root file is unreadable
# to the runtime user (10000) the other syncs exec as.
APPROVAL_PROPOSALS_DIR = "/opt/data/.hub/proposals"
_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
KANBAN_STATUSES = frozenset(
    {"triage", "todo", "scheduled", "ready", "running", "review", "done", "blocked", "archived"}
)
KANBAN_BLOCK_KINDS = frozenset({"needs_input", "capability", "transient", "dependency"})
# KANBAN_NOTIFY_SESSION_PREFIX now lives in slack_format.py (shared with
# personal_notifier.py — see S4 in the 20260807 integration review).
# A card sitting in `running` this long gets one "still working" nudge. Long
# jobs are legitimate; the nudge fires once per card (DB-unique), never again.
KANBAN_NOTIFY_STALLED_AFTER_SECONDS = 3 * 3600.0
# Never notify for board history older than this. The claim table dedupes
# forever, but if it is ever reset or a volume is restored from backup, this
# stops the worker from replaying weeks of "done" into people's DMs.
KANBAN_NOTIFY_MAX_AGE_SECONDS = 48 * 3600.0
# Stuck-task watchdog: a running task whose worker stopped heartbeating is
# auto-reclaimed (a fresh run usually takes a different path and succeeds —
# observed 2026-08-09: run 53 wedged in an environment-probe loop, run 55
# completed after a manual reclaim). Repeated consecutive stuck runs get
# blocked instead, so a genuinely broken task stops burning tokens/CPU.
KANBAN_STUCK_HEARTBEAT_MAX_STALE_SECONDS = 10 * 60
KANBAN_STUCK_MAX_CONSECUTIVE = 2
KANBAN_WATCHDOG_INTERVAL_SECONDS = 5 * 60


def parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def sanitize_detail(error: BaseException) -> str:
    return re.sub(r"[^\x20-\x7e]", "?", str(error))[:320]


# Every provisioning failure used to be stored as the single code
# `provisioning_failed`, so an exhausted port pool was indistinguishable from a
# missing company-base snapshot without SSH access to journald. These needles are
# matched against the exception text that provision-employee-runtimes.py raises,
# so they track that script's real messages rather than invented categories.
# Order matters: the specific entries must precede the generic "is missing:".
PROVISIONING_FAILURE_PATTERNS: tuple[tuple[str, str], ...] = (
    ("no loopback port is available", "port_pool_exhausted"),
    ("loopback port is already in use", "port_in_use"),
    ("did not become healthy", "health_timeout"),
    ("entered state", "container_unhealthy"),
    ("expected exactly one container", "container_missing"),
    ("hawala company context is not installed", "company_base_missing"),
    ("compose overlay is missing", "compose_overlay_missing"),
    ("google oauth client file is missing", "google_oauth_client_missing"),
    ("google oauth client", "google_oauth_client_invalid"),
    ("deployment identity does not match", "deployment_identity_conflict"),
    ("runtime worker supabase configuration", "worker_auth_failed"),
    ("did not return an access token", "worker_auth_failed"),
    ("provisioning api request failed", "provisioning_api_failed"),
    ("returned invalid output", "provisioner_bad_output"),
    ("permissions are too broad", "runtime_path_unsafe"),
    ("refusing non-directory runtime path", "runtime_path_unsafe"),
    ("is missing:", "runtime_source_missing"),
)


def classify_provisioning_failure(error: BaseException) -> tuple[str, str]:
    """Map a provisioning exception to (error_code, sanitized_detail)."""
    detail = sanitize_detail(error)
    if isinstance(error, subprocess.TimeoutExpired):
        return "provisioner_timeout", detail or "provisioner exceeded its time budget"
    haystack = detail.lower()
    for needle, code in PROVISIONING_FAILURE_PATTERNS:
        if needle in haystack:
            return code, detail
    return "provisioning_failed", detail


# A deterministic failure — a missing image, an exhausted port pool — otherwise
# burns all ten attempts in about two minutes at a 1s poll, so the user reaches a
# terminal dead end before they can even read the first error. Backing off gives
# a transient cause time to clear and a person time to react.
PROVISIONING_BACKOFF_BASE_SECONDS = 30.0
PROVISIONING_BACKOFF_CAP_SECONDS = 900.0


def provisioning_backoff_seconds(attempt_count: int) -> float:
    if attempt_count <= 0:
        return 0.0
    delay = PROVISIONING_BACKOFF_BASE_SECONDS * (2 ** (attempt_count - 1))
    return float(min(delay, PROVISIONING_BACKOFF_CAP_SECONDS))


def json_request(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    payload: Any = None,
    timeout: float = 30,
) -> Any:
    body = None if payload is None else json.dumps(payload, separators=(",", ":")).encode()
    request = urllib.request.Request(url, data=body, method=method)
    request.add_header("User-Agent", "hermes-runtime-bridge/1.0")
    if body is not None:
        request.add_header("Content-Type", "application/json")
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        raise HttpFailure(error.code) from error


class SupabaseBridge:
    def __init__(self, runtime_ids: tuple[str, ...]) -> None:
        self.base_url = required("SUPABASE_URL").rstrip("/")
        self.api_key = required("SUPABASE_PUBLISHABLE_KEY")
        self.email = required("BRIDGE_EMAIL")
        self.password = required("BRIDGE_PASSWORD")
        self.access_token = ""
        self.refresh_token = ""
        self.expires_at = 0.0
        self.user_id = ""
        self.runtime_ids = runtime_ids

    def authenticate(self) -> None:
        response = json_request(
            f"{self.base_url}/auth/v1/token?grant_type=password",
            method="POST",
            headers={"apikey": self.api_key},
            payload={"email": self.email, "password": self.password},
        )
        self._accept_session(response)

    def _accept_session(self, response: dict[str, Any]) -> None:
        self.access_token = response["access_token"]
        self.refresh_token = response["refresh_token"]
        self.expires_at = time.time() + int(response.get("expires_in", 3600)) - 60
        self.user_id = response["user"]["id"]

    def ensure_session(self) -> None:
        if self.access_token and time.time() < self.expires_at:
            return
        if not self.refresh_token:
            self.authenticate()
            return
        try:
            response = json_request(
                f"{self.base_url}/auth/v1/token?grant_type=refresh_token",
                method="POST",
                headers={"apikey": self.api_key},
                payload={"refresh_token": self.refresh_token},
            )
            self._accept_session(response)
        except HttpFailure:
            self.authenticate()

    def rest(
        self,
        table: str,
        *,
        method: str = "GET",
        query: list[tuple[str, str]] | None = None,
        payload: Any = None,
        prefer: str | None = None,
    ) -> Any:
        self.ensure_session()
        encoded = urllib.parse.urlencode(query or [])
        url = f"{self.base_url}/rest/v1/{table}"
        if encoded:
            url += f"?{encoded}"
        headers = {
            "apikey": self.api_key,
            "Authorization": f"Bearer {self.access_token}",
        }
        if prefer:
            headers["Prefer"] = prefer
        try:
            return json_request(url, method=method, headers=headers, payload=payload)
        except HttpFailure as error:
            if error.status != 401:
                raise
            self.access_token = ""
            self.refresh_token = ""
            self.ensure_session()
            headers["Authorization"] = f"Bearer {self.access_token}"
            return json_request(url, method=method, headers=headers, payload=payload)

    def heartbeat(self) -> None:
        timestamp = iso()
        self.rest(
            "runtime_workers",
            method="PATCH",
            query=[("user_id", f"eq.{self.user_id}")],
            payload={
                "last_seen_at": timestamp,
                "updated_at": timestamp,
                "metadata": {"host": "hermes-pilot-01", "transport": "supabase-job-bridge"},
            },
            prefer="return=minimal",
        )

    def reap_expired_jobs(self) -> list[dict[str, Any]]:
        """Fail our own leases that ran out, and say which jobs those were.

        Without this a worker restart in the middle of a run strands the row in
        'running' forever: nothing ever retries it. Failing the row is only half
        the repair, though — the other half is telling the person, which is why
        this returns the rows instead of swallowing them. For a Slack DM an
        unanswered message is indistinguishable from Saad ignoring you.

        Scoped to claimed_by = self because the update policy's WITH CHECK
        requires it, so another worker's dead leases are not ours to reclaim.
        """
        stale = iso()
        reaped = self.rest(
            "runtime_jobs",
            method="PATCH",
            query=[
                ("status", "eq.running"),
                ("claimed_by", f"eq.{self.user_id}"),
                ("lease_expires_at", f"lt.{stale}"),
            ],
            payload={
                "completed_at": stale,
                "error": "worker_timeout",
                "input_content": None,
                # message is cleared by the trigger, not here — see finish().
                "lease_expires_at": None,
                "status": "failed",
                "updated_at": stale,
            },
            prefer="return=representation",
        )
        return reaped if isinstance(reaped, list) else []

    def renew_lease(self, job_id: str) -> None:
        """Extend the lease on a job this worker is still streaming.

        Long legitimate turns are now unbounded while frames keep arriving, so
        the 15-minute claim lease must follow along: without this a worker
        restart mid-stream would reap the row as worker_timeout on work that
        was actually progressing. Best-effort — a failure here only narrows
        the restart-recovery window, it never fails the turn.
        """
        timestamp = now()
        self.rest(
            "runtime_jobs",
            method="PATCH",
            query=[
                ("id", f"eq.{job_id}"),
                ("status", "eq.running"),
                ("claimed_by", f"eq.{self.user_id}"),
            ],
            payload={
                "lease_expires_at": iso(timestamp + timedelta(minutes=15)),
                "updated_at": iso(timestamp),
            },
            prefer="return=minimal",
        )

    def claim(self) -> dict[str, Any] | None:
        runtime_filter = f"in.({','.join(self.runtime_ids)})"
        jobs = self.rest(
            "runtime_jobs",
            query=[
                (
                    "select",
                    "id,organization_id,user_id,runtime_id,conversation_id,session_id,message,input_content,workspace_mode,runtime_profile,source_metadata",
                ),
                ("status", "eq.queued"),
                ("runtime_id", runtime_filter),
                ("order", "created_at.asc"),
                ("limit", "1"),
            ],
        )
        if not jobs:
            return None
        job = jobs[0]
        timestamp = now()
        claimed = self.rest(
            "runtime_jobs",
            method="PATCH",
            query=[
                ("id", f"eq.{job['id']}"),
                ("status", "eq.queued"),
                ("claimed_by", "is.null"),
            ],
            payload={
                "claimed_at": iso(timestamp),
                "claimed_by": self.user_id,
                "lease_expires_at": iso(timestamp + timedelta(minutes=15)),
                "status": "running",
                "updated_at": iso(timestamp),
            },
            prefer="return=representation",
        )
        return claimed[0] if claimed else None

    def provisioning_retry_due(self, row: dict[str, Any]) -> bool:
        """A freshly failed row waits out its backoff; anything pending runs now."""
        if row.get("status") != "failed":
            return True
        delay = provisioning_backoff_seconds(int(row.get("attempt_count") or 0))
        if delay <= 0:
            return True
        updated = parse_iso(row.get("updated_at"))
        if updated is None:
            return True
        return now() - updated >= timedelta(seconds=delay)

    def claim_provisioning(self) -> dict[str, Any] | None:
        stale_before = iso(now() - timedelta(minutes=10))
        self.rest(
            "runtime_provisioning_requests",
            method="PATCH",
            query=[
                ("assigned_worker_user_id", f"eq.{self.user_id}"),
                ("workspace_mode", "eq.personal"),
                ("status", "eq.claimed"),
                ("claimed_at", f"lt.{stale_before}"),
            ],
            payload={"error_code": "worker_timeout", "status": "failed"},
            prefer="return=minimal",
        )
        jobs = self.rest(
            "runtime_provisioning_requests",
            query=[
                (
                    "select",
                    "id,organization_id,user_id,runtime_id,workspace_mode,status,attempt_count,updated_at",
                ),
                ("assigned_worker_user_id", f"eq.{self.user_id}"),
                ("workspace_mode", "eq.personal"),
                ("status", "in.(pending,failed)"),
                ("attempt_count", "lt.10"),
                ("order", "created_at.asc"),
                ("limit", "10"),
            ],
        )
        # A backed-off row must not block the ones behind it, hence the widened
        # limit and the client-side scan: PostgREST cannot express a delay that
        # varies with attempt_count.
        job = next((row for row in jobs if self.provisioning_retry_due(row)), None)
        if job is None:
            return None
        claimed = self.rest(
            "runtime_provisioning_requests",
            method="PATCH",
            query=[
                ("id", f"eq.{job['id']}"),
                ("status", "in.(pending,failed)"),
            ],
            payload={"status": "claimed"},
            prefer="return=representation",
        )
        return claimed[0] if claimed else None

    def personal_setup(self, runtime_id: str) -> dict[str, Any]:
        rows = self.rest(
            "personal_agent_setups",
            query=[
                (
                    "select",
                    "runtime_id,display_name,purpose,start_mode,inherits_company_knowledge,inherits_company_skills",
                ),
                ("runtime_id", f"eq.{runtime_id}"),
                ("limit", "1"),
            ],
        )
        if not isinstance(rows, list) or len(rows) != 1:
            raise RuntimeError("Personal Agent setup was not found for the assigned runtime")
        return rows[0]

    def finish_provisioning(
        self,
        job: dict[str, Any],
        *,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
        failure_detail: str | None = None,
    ) -> None:
        timestamp = iso()
        if error_code:
            safe_code = error_code if re.fullmatch(r"[a-z0-9_]{1,80}", error_code) else "provisioning_failed"
            self.rest(
                "runtime_instances",
                method="PATCH",
                query=[("id", f"eq.{job['runtime_id']}")],
                payload={"status": "unhealthy", "updated_at": timestamp},
                prefer="return=minimal",
            )
            self.rest(
                "runtime_provisioning_requests",
                method="PATCH",
                query=[("id", f"eq.{job['id']}"), ("status", "eq.claimed")],
                payload={
                    "error_code": safe_code,
                    # Column check caps this at 320; the classifier already trims.
                    "failure_detail": (failure_detail or None) and failure_detail[:320],
                    "status": "failed",
                },
                prefer="return=minimal",
            )
            return

        if result is None:
            raise RuntimeError("Provisioning result is required")
        self.rest(
            "runtime_instances",
            method="PATCH",
            query=[("id", f"eq.{job['runtime_id']}")],
            payload={
                "container_ref": result["container_ref"],
                "host_ref": os.environ.get("HERMES_RUNTIME_HOST_REF", "digitalocean-pilot-01"),
                "last_seen_at": timestamp,
                "status": "ready",
                "updated_at": timestamp,
                "volume_ref": result["volume_ref"],
            },
            prefer="return=minimal",
        )
        self.rest(
            "runtime_provisioning_requests",
            method="PATCH",
            query=[("id", f"eq.{job['id']}"), ("status", "eq.claimed")],
            payload={"error_code": None, "status": "ready"},
            prefer="return=minimal",
        )
        self.grant_personal_registrar(str(job["runtime_id"]))

    def grant_personal_registrar(self, runtime_id: str) -> None:
        """Best-effort: authorize the shared Agent Registry registrar for a
        fresh Personal runtime. Must never fail provisioning after it has
        already been marked ready."""
        try:
            self.rest(
                "rpc/grant_personal_registrar",
                method="POST",
                payload={"target_runtime_id": runtime_id},
            )
            print(f"registrar_granted runtime={runtime_id}", flush=True)
        except Exception as error:  # noqa: BLE001 - grant is best-effort
            print(
                f"registrar_grant_failed runtime={runtime_id} type={type(error).__name__}",
                flush=True,
            )

    def claim_connection(self) -> dict[str, Any] | None:
        try:
            self.rest(
                "runtime_connection_jobs",
                method="PATCH",
                query=[
                    ("status", "eq.running"),
                    ("claimed_by", f"eq.{self.user_id}"),
                    ("lease_expires_at", f"lt.{iso()}"),
                ],
                payload={
                    "error_code": "worker_timeout",
                    "request": {},
                    "result": {},
                    "status": "failed",
                    "updated_at": iso(),
                },
                prefer="return=minimal",
            )
        except HttpFailure as error:
            if error.status == 404:
                return None
            raise
        runtime_filter = f"in.({','.join(self.runtime_ids)})"
        try:
            jobs = self.rest(
                "runtime_connection_jobs",
                query=[
                    (
                        "select",
                        "id,organization_id,user_id,runtime_id,provider,operation,request,status",
                    ),
                    ("status", "eq.queued"),
                    ("runtime_id", runtime_filter),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
        except HttpFailure as error:
            if error.status == 404:
                return None
            raise
        if not jobs:
            return None
        job = jobs[0]
        timestamp = now()
        claimed = self.rest(
            "runtime_connection_jobs",
            method="PATCH",
            query=[
                ("id", f"eq.{job['id']}"),
                ("status", "eq.queued"),
                ("claimed_by", "is.null"),
            ],
            payload={
                "claimed_at": iso(timestamp),
                "claimed_by": self.user_id,
                "lease_expires_at": iso(timestamp + timedelta(minutes=2)),
                "status": "running",
                "updated_at": iso(timestamp),
            },
            prefer="return=representation",
        )
        return claimed[0] if claimed else None

    def claim_company_config(self) -> dict[str, Any] | None:
        runtime_filter = f"in.({','.join(self.runtime_ids)})"
        try:
            jobs = self.rest(
                "company_config_jobs",
                query=[
                    (
                        "select",
                        "id,organization_id,runtime_id,revision_id,operation,request,status",
                    ),
                    ("status", "eq.queued"),
                    ("runtime_id", runtime_filter),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
        except HttpFailure as error:
            if error.status == 404:
                return None
            raise
        if not jobs:
            return None
        job = jobs[0]
        timestamp = now()
        claimed = self.rest(
            "company_config_jobs",
            method="PATCH",
            query=[
                ("id", f"eq.{job['id']}"),
                ("status", "eq.queued"),
                ("claimed_by", "is.null"),
            ],
            payload={
                "claimed_at": iso(timestamp),
                "claimed_by": self.user_id,
                "lease_expires_at": iso(timestamp + timedelta(minutes=3)),
                "status": "running",
                "updated_at": iso(timestamp),
            },
            prefer="return=representation",
        )
        if not claimed:
            return None
        if claimed[0].get("revision_id"):
            self.rest(
                "company_brain_config_revisions",
                method="PATCH",
                query=[("id", f"eq.{claimed[0]['revision_id']}"), ("status", "eq.queued")],
                payload={"status": "applying", "updated_at": iso(timestamp)},
                prefer="return=minimal",
            )
        return claimed[0]

    def claim_company_integration(self) -> dict[str, Any] | None:
        runtime_filter = f"in.({','.join(self.runtime_ids)})"
        try:
            self.rest(
                "company_integration_jobs",
                method="PATCH",
                query=[
                    ("status", "eq.running"),
                    ("claimed_by", f"eq.{self.user_id}"),
                    ("lease_expires_at", f"lt.{iso()}"),
                ],
                payload={
                    "error_code": "worker_timeout",
                    "request": {},
                    "result": {},
                    "status": "failed",
                    "updated_at": iso(),
                },
                prefer="return=minimal",
            )
            jobs = self.rest(
                "company_integration_jobs",
                query=[
                    (
                        "select",
                        "id,organization_id,runtime_id,provider,operation,request,status,created_by",
                    ),
                    ("status", "eq.queued"),
                    ("runtime_id", runtime_filter),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
        except HttpFailure as error:
            if error.status == 404:
                return None
            raise
        if not jobs:
            return None
        job = jobs[0]
        timestamp = now()
        claimed = self.rest(
            "company_integration_jobs",
            method="PATCH",
            query=[
                ("id", f"eq.{job['id']}"),
                ("status", "eq.queued"),
                ("claimed_by", "is.null"),
            ],
            payload={
                "claimed_at": iso(timestamp),
                "claimed_by": self.user_id,
                "lease_expires_at": iso(timestamp + timedelta(minutes=3)),
                "status": "running",
                "updated_at": iso(timestamp),
            },
            prefer="return=representation",
        )
        return claimed[0] if claimed else None

    def finish_company_integration(
        self,
        job: dict[str, Any],
        *,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> None:
        timestamp = iso()
        safe_code = None
        if error_code:
            safe_code = error_code if re.fullmatch(r"[a-z0-9_]{1,80}", error_code) else "connection_operation_failed"
        safe_result = result or {}
        self.rest(
            "company_integration_jobs",
            method="PATCH",
            query=[("id", f"eq.{job['id']}"), ("claimed_by", f"eq.{self.user_id}")],
            payload={
                "completed_at": timestamp,
                "error_code": safe_code,
                "lease_expires_at": None,
                "request": {},
                "result": safe_result,
                "status": "failed" if safe_code else "completed",
                "updated_at": timestamp,
            },
            prefer="return=minimal",
        )

        operation = str(job.get("operation") or "")
        connected = safe_result.get("connected") is True
        integration_update: dict[str, Any] = {
            "error_code": safe_code,
            "last_checked_at": timestamp,
            "updated_at": timestamp,
        }
        if safe_code:
            integration_update["status"] = "error"
        elif operation == "authorize_start":
            integration_update.update({"enabled": False, "status": "needs_auth"})
        elif operation == "set_enabled":
            enabled = safe_result.get("enabled") is True
            integration_update.update({
                "enabled": enabled,
                "status": "connected" if enabled and connected else "disabled" if not enabled else "needs_auth",
            })
        elif operation == "revoke":
            integration_update.update({
                "enabled": False,
                "secret_reference": None,
                "status": "disabled",
            })
        elif connected:
            integration_update.update({
                "enabled": True,
                "secret_reference": f"runtime-mcp:{job['provider']}",
                "status": "connected",
            })
        else:
            integration_update.update({"enabled": False, "status": "needs_auth"})
        self.rest(
            "company_integrations",
            method="PATCH",
            query=[
                ("organization_id", f"eq.{job['organization_id']}"),
                ("provider", f"eq.{job['provider']}"),
            ],
            payload=integration_update,
            prefer="return=minimal",
        )

    def finish_company_config(
        self,
        job: dict[str, Any],
        *,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> None:
        timestamp = iso()
        safe_code = None
        if error_code:
            safe_code = error_code if re.fullmatch(r"[a-z0-9_]{1,80}", error_code) else "config_apply_failed"
        self.rest(
            "company_config_jobs",
            method="PATCH",
            query=[("id", f"eq.{job['id']}"), ("claimed_by", f"eq.{self.user_id}")],
            payload={
                "completed_at": timestamp,
                "error_code": safe_code,
                "lease_expires_at": None,
                "result": result or {},
                "status": "failed" if safe_code else "completed",
                "updated_at": timestamp,
            },
            prefer="return=minimal",
        )
        revision_id = job.get("revision_id")
        if revision_id:
            self.rest(
                "company_brain_config_revisions",
                method="PATCH",
                query=[("id", f"eq.{revision_id}")],
                payload={
                    "applied_at": None if safe_code else timestamp,
                    "error_code": safe_code,
                    "status": "failed" if safe_code else "applied",
                    "updated_at": timestamp,
                },
                prefer="return=minimal",
            )
            if not safe_code:
                self.rest(
                    "company_brain_config_revisions",
                    method="PATCH",
                    query=[
                        ("organization_id", f"eq.{job['organization_id']}"),
                        ("id", f"neq.{revision_id}"),
                        ("status", "eq.applied"),
                    ],
                    payload={"status": "superseded", "updated_at": timestamp},
                    prefer="return=minimal",
                )

    # append_event() was removed deliberately. It mirrored every assistant frame
    # into runtime_job_events for a browser that can no longer read them — the
    # Hub has zero references to that table and /api/hermes/chat/[jobId] returns
    # 410. Re-adding it would put plaintext replies back into Supabase. If a
    # future surface needs streaming it cannot reach over loopback, give it a
    # transport that does not persist, rather than restoring this.

    def finish(self, job_id: str, *, error: str | None = None) -> None:
        timestamp = iso()
        self.rest(
            "runtime_jobs",
            method="PATCH",
            query=[("id", f"eq.{job_id}"), ("claimed_by", f"eq.{self.user_id}")],
            payload={
                "completed_at": timestamp,
                "error": error,
                # The queue is a courier, not an archive, so the plaintext has no
                # purpose here once the runtime has it. `message` is deliberately
                # NOT cleared from this payload: `authenticated` holds UPDATE on
                # eight columns and message is not one of them (it is insert-only),
                # so naming it here makes PostgREST reject the whole PATCH with a
                # 403 and the worker cannot claim anything at all. The clearing is
                # done by the clear_completed_runtime_job_message trigger instead,
                # which needs no grant and cannot be bypassed by another writer.
                "input_content": None,
                "lease_expires_at": None,
                "status": "failed" if error else "completed",
                "updated_at": timestamp,
            },
            prefer="return=minimal",
        )

    def slack_delivery(self, job_id: str) -> dict[str, Any] | None:
        try:
            rows = self.rest(
                "personal_slack_deliveries",
                query=[
                    (
                        "select",
                        "id,user_id,slack_team_id,slack_channel_id,"
                        "slack_message_ts,slack_thread_ts,status",
                    ),
                    ("runtime_job_id", f"eq.{job_id}"),
                    ("status", "eq.pending"),
                    ("limit", "1"),
                ],
            )
        except HttpFailure as error:
            if error.status == 404:
                return None
            raise
        return rows[0] if isinstance(rows, list) and rows else None

    def claim_task_notifications(
        self,
        runtime_id: str,
        candidates: list[dict[str, Any]],
        resets: list[dict[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        """Claim Slack notifications for finished/blocked/stalled Kanban cards.

        The definer enforces at-most-one notification per (task, kind) with a
        unique constraint and resolves the card's `slack_personal_*` session id
        to the originating DM thread. Only rows this call newly claimed come
        back; a candidate that lost the race, was already handled, or has no
        Slack route (recorded as `skipped`) is absent from the response.

        `resets` names cards currently back in an active state: their `blocked`
        rows are deleted so a later re-block notifies again (20260807070000).
        Omitted when empty, which also keeps the call compatible with the
        two-argument function if the migration has not landed yet.
        """
        payload: dict[str, Any] = {
            "target_runtime_id": runtime_id,
            "target_candidates": candidates,
        }
        if resets:
            payload["target_resets"] = resets
        rows = self.rest(
            "rpc/claim_personal_task_notifications",
            method="POST",
            payload=payload,
        )
        return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []

    def finish_task_notification(self, notification_id: str, *, error_code: str | None = None) -> None:
        safe_code = None
        if error_code:
            safe_code = error_code if re.fullmatch(r"[a-z0-9_]{1,80}", error_code) else "slack_delivery_failed"
        self.rest(
            "rpc/finish_personal_task_notification",
            method="POST",
            payload={
                "target_notification_id": notification_id,
                "target_error_code": safe_code,
            },
            prefer="return=minimal",
        )

    def finish_slack_delivery(self, delivery_id: str, *, error_code: str | None = None) -> None:
        safe_code = None
        if error_code:
            safe_code = error_code if re.fullmatch(r"[a-z0-9_]{1,80}", error_code) else "slack_delivery_failed"
        self.rest(
            "personal_slack_deliveries",
            method="PATCH",
            query=[("id", f"eq.{delivery_id}"), ("status", "eq.pending")],
            payload={
                "error_code": safe_code,
                "status": "failed" if safe_code else "sent",
                "updated_at": iso(),
            },
            prefer="return=minimal",
        )

    # ── unified notification rail (20260807141000) ─────────────────────────
    # All three swallow a 404 HttpFailure: it means the rail migration has not
    # landed on this environment yet, which must degrade to "no proactive
    # DMs", never to a crashed poll loop.

    def enqueue_personal_notification(self, runtime_id: str, event: dict[str, Any]) -> str | None:
        try:
            result = self.rest(
                "rpc/enqueue_personal_notification",
                method="POST",
                payload={
                    "target_runtime_id": runtime_id,
                    "target_event_kind": event["event_kind"],
                    "target_title": event["title"],
                    "target_body": event.get("body") or "",
                    "target_hub_link": event.get("hub_link"),
                    "target_dedupe_key": event["dedupe_key"],
                },
            )
        except HttpFailure as error:
            if error.status == 404:
                return None
            raise
        return result if isinstance(result, str) else None

    def claim_personal_notifications(self, limit: int = 20) -> list[dict[str, Any]]:
        try:
            rows = self.rest(
                "rpc/claim_personal_notifications",
                method="POST",
                payload={"target_limit": limit},
            )
        except HttpFailure as error:
            if error.status == 404:
                return []
            raise
        return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []

    def finish_personal_notification(
        self, notification_id: str, status: str, error_code: str | None = None
    ) -> None:
        safe_code = None
        if error_code:
            safe_code = error_code if re.fullmatch(r"[a-z0-9_]{1,80}", error_code) else "slack_delivery_failed"
        try:
            self.rest(
                "rpc/finish_personal_notification",
                method="POST",
                payload={
                    "target_notification_id": notification_id,
                    "target_status": status,
                    "target_error_code": safe_code,
                },
                prefer="return=minimal",
            )
        except HttpFailure as error:
            if error.status == 404:
                return
            raise

    def record_lifecycle_event(
        self, runtime_id: str, event_type: str, metadata: dict[str, Any] | None = None
    ) -> None:
        """Best-effort append to the owner-visible activity ledger.

        Same contract as recordAuditEvent in lib/hermes/audit.ts: an audit
        write must never fail the action it describes, so every failure is
        swallowed to a log line.
        """
        try:
            self.rest(
                "rpc/record_runtime_lifecycle_event",
                method="POST",
                payload={
                    "target_runtime_id": runtime_id,
                    "target_event_type": event_type,
                    "target_metadata": metadata or {},
                },
                prefer="return=minimal",
            )
        except BaseException as error:
            print(
                f"lifecycle_event_failed runtime={runtime_id[:8]} event={event_type} "
                f"type={type(error).__name__}",
                flush=True,
            )

    def finish_connection(
        self,
        job_id: str,
        *,
        result: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> None:
        timestamp = iso()
        self.rest(
            "runtime_connection_jobs",
            method="PATCH",
            query=[("id", f"eq.{job_id}"), ("claimed_by", f"eq.{self.user_id}")],
            payload={
                "completed_at": timestamp,
                "error_code": error_code,
                "lease_expires_at": None,
                "request": {},
                "result": result or {},
                "status": "failed" if error_code else "completed",
                "updated_at": timestamp,
            },
            prefer="return=minimal",
        )

    def sync_agent_routines(self, runtime_id: str, routines: list[dict[str, Any]], profile: str = "default") -> None:
        # Full-snapshot upsert via the SECURITY DEFINER RPC; the Hub only reads
        # runtime_agent_routines, so the container stays the source of truth.
        self.rest(
            "rpc/sync_runtime_profile_routines",
            method="POST",
            payload={"p_runtime_id": runtime_id, "p_profile": ProfileScope(profile).name, "p_routines": routines},
            prefer="return=minimal",
        )

    def claim_task_op(self) -> dict[str, Any] | None:
        """Claim one queued Kanban write op for a runtime this worker serves.

        The dashboard enqueues create/comment/unblock/archive through
        `enqueue_agent_task_op`; the worker turns each into a `hermes kanban …`
        call inside the container. Claim shape mirrors claim_company_config: an
        atomic PATCH guarded on (status=queued, claimed_by is null) so two
        workers never run the same op.
        """
        runtime_filter = f"in.({','.join(self.runtime_ids)})"
        # Any failure on this path returns None rather than propagating: a task-op
        # error must never crash the main loop, which would stall chat, Slack, and
        # provisioning for every user this worker serves.
        try:
            ops = self.rest(
                "runtime_agent_task_ops",
                query=[
                    (
                        "select",
                        "id,runtime_id,op,title,body,assignee,priority,"
                        "parent_task_id,target_task_id,note,"
                        "workspace,skills,target_status,board,swarm_spec,request_key",
                    ),
                    ("status", "eq.queued"),
                    ("runtime_id", runtime_filter),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
            if not ops:
                return None
            op = ops[0]
            timestamp = now()
            claimed = self.rest(
                "runtime_agent_task_ops",
                method="PATCH",
                query=[
                    ("id", f"eq.{op['id']}"),
                    ("status", "eq.queued"),
                    ("claimed_by", "is.null"),
                ],
                payload={
                    "claimed_at": iso(timestamp),
                    "claimed_by": self.user_id,
                    "lease_expires_at": iso(timestamp + timedelta(minutes=3)),
                    "status": "running",
                    "updated_at": iso(timestamp),
                },
                prefer="return=representation",
            )
            if not claimed:
                # Lost the race to another worker; nothing to do this pass.
                return None
            return claimed[0]
        except HttpFailure as error:
            if error.status != 404:
                print(f"task_op_claim_failed status={error.status}", flush=True)
            return None

    def finish_task_op(
        self,
        op_id: str,
        *,
        created_task_id: str | None = None,
        result: str | None = None,
        error: str | None = None,
    ) -> None:
        timestamp = iso()
        safe_error = None
        if error:
            safe_error = re.sub(r"[^\x20-\x7e]", "?", str(error))[:2000]
        self.rest(
            "runtime_agent_task_ops",
            method="PATCH",
            query=[("id", f"eq.{op_id}"), ("claimed_by", f"eq.{self.user_id}")],
            payload={
                "completed_at": timestamp,
                "created_task_id": (created_task_id or None),
                "error": safe_error,
                "lease_expires_at": None,
                "result": (result[:8000] if result else None),
                "status": "failed" if safe_error else "done",
                # The op queue is orchestration, not storage: clear the task
                # content once the op has been turned into a card/action so
                # nothing task-shaped lingers in Supabase (2026-08-08 decision).
                "title": None,
                "body": None,
                "note": None,
                "updated_at": timestamp,
            },
            prefer="return=minimal",
        )


class RuntimeTarget:
    def __init__(self, runtime_id: str, value: Any) -> None:
        if not isinstance(value, dict):
            raise RuntimeError(f"Runtime target must be an object: {runtime_id}")
        if not re.fullmatch(r"[0-9a-f-]{36}", runtime_id, re.IGNORECASE):
            raise RuntimeError(f"Invalid runtime target ID: {runtime_id}")
        base_url = value.get("base_url")
        api_key = value.get("api_key")
        container_ref = value.get("container_ref")
        profile = value.get("profile", "default")
        workspace_mode = value.get("workspace_mode", "personal")
        if not isinstance(base_url, str) or not base_url.startswith("http://127.0.0.1:"):
            raise RuntimeError(f"Runtime target must use loopback HTTP: {runtime_id}")
        if not isinstance(api_key, str) or not api_key.strip():
            raise RuntimeError(f"Runtime target API key is missing: {runtime_id}")
        if container_ref is not None and (
            not isinstance(container_ref, str)
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", container_ref)
        ):
            raise RuntimeError(f"Invalid runtime target container: {runtime_id}")
        if not isinstance(profile, str) or not re.fullmatch(
            r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", profile
        ):
            raise RuntimeError(f"Invalid runtime target profile: {runtime_id}")
        if workspace_mode not in ("company", "personal"):
            raise RuntimeError(f"Invalid runtime target workspace mode: {runtime_id}")
        self.runtime_id = runtime_id
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key.strip()
        self.container_ref = container_ref
        self.profile = profile
        self.workspace_mode = workspace_mode


def load_runtime_targets() -> dict[str, RuntimeTarget]:
    path = required("HERMES_RUNTIME_TARGETS_FILE")
    file_stat = os.stat(path)
    if not stat.S_ISREG(file_stat.st_mode):
        raise RuntimeError("Runtime targets path must be a regular file")
    if file_stat.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise RuntimeError("Runtime targets file must not be accessible by group or others")
    with open(path, encoding="utf-8") as handle:
        payload = json.load(handle)
    if not isinstance(payload, dict) or not payload:
        raise RuntimeError("Runtime targets file must contain at least one target")
    return {runtime_id: RuntimeTarget(runtime_id, value) for runtime_id, value in payload.items()}


class HermesRuntime:
    def __init__(self) -> None:
        self.targets = load_runtime_targets()

    @property
    def runtime_ids(self) -> tuple[str, ...]:
        return tuple(sorted(self.targets))

    def target(self, job: dict[str, Any]) -> RuntimeTarget:
        runtime_id = str(job.get("runtime_id", ""))
        target = self.targets.get(runtime_id)
        if target is None:
            raise RuntimeError(f"No configured target for runtime ID: {runtime_id}")
        return target

    @staticmethod
    def profile_url(target: RuntimeTarget) -> str:
        return f"{target.base_url}/p/{urllib.parse.quote(target.profile, safe='')}"

    def _request(self, target: RuntimeTarget, path: str, payload: Any, *, stream: bool = False):
        body = json.dumps(payload, separators=(",", ":")).encode()
        request = urllib.request.Request(
            f"{self.profile_url(target)}{path}", data=body, method="POST"
        )
        request.add_header("Authorization", f"Bearer {target.api_key}")
        request.add_header("Content-Type", "application/json")
        request.add_header("Accept", "text/event-stream" if stream else "application/json")
        return urllib.request.urlopen(request, timeout=300 if stream else 30)

    def health(self, *, strict: bool = True) -> tuple[str, ...]:
        """Probe every runtime; return the ids that did not answer.

        `strict` is for `--health-only`, the deploy probe, where an unreachable
        runtime is the answer being asked for. The serving loop must not be
        strict: runtimes restart routinely — provisioning restarts them, and so
        does anyone working inside one — and this probe runs before the loop
        starts. Exiting on it took the whole bridge down for *every* user each
        time one personal container bounced, and systemd restarted it straight
        back into the same failing probe (six times on 2026-08-06). A runtime
        that is down is a per-job failure, which process_job already reports to
        the person who is waiting.
        """
        unreachable: list[str] = []
        for runtime_id in sorted(self.targets):
            try:
                self.health_target(self.targets[runtime_id])
            except BaseException as error:
                if strict:
                    raise
                unreachable.append(runtime_id)
                print(
                    f"runtime_unreachable runtime={runtime_id} type={type(error).__name__}",
                    flush=True,
                )
        return tuple(unreachable)

    def health_target(self, target: RuntimeTarget) -> None:
        request = urllib.request.Request(f"{self.profile_url(target)}/health/detailed")
        request.add_header("Authorization", f"Bearer {target.api_key}")
        with urllib.request.urlopen(request, timeout=15) as response:
            if response.status != 200:
                raise HttpFailure(response.status, "Saad health check failed")

    @staticmethod
    def session_title(job: dict[str, Any]) -> str:
        """What the Hub sidebar shows for this thread.

        It used to be `Saad <id fragment>`, which told the reader nothing —
        a list of Slack threads all looked alike. Use the opening message
        instead. The runtime keeps a unique index on session titles, so append
        the same deterministic suffix the Hub uses (`runtimeSessionTitle` in
        `lib/hermes/runtime-client.ts`): two DMs that both open with "hi" must
        not collide, and the Hub strips the suffix back off for display.

        The title is only read on creation — a 409 means the session already has
        one — so this is the first message of the thread, not the latest.
        """
        suffix = f" · {str(job['session_id'])[-12:]}"
        opening = " ".join(str(job.get("message") or "").split())
        # A channel-originated thread is titled "#room first message…" so the
        # Hub sidebar says which room it came from; DMs stay untouched.
        room = str(job.get("slack_channel_label") or "").strip()
        if room:
            opening = f"{room} {opening}".strip()
        readable = opening[: max(1, 72 - len(suffix))].rstrip()
        if not readable:
            readable = f"Saad {str(job['conversation_id'])[-8:]}"
        return f"{readable}{suffix}"

    def create_session(
        self, job: dict[str, Any], *, model: str | None = None, provider: str | None = None
    ) -> None:
        target = self.target(job)
        session_payload: dict[str, Any] = {
            "id": job["session_id"],
            "source": "dashboard",
            "title": self.session_title(job),
        }
        if model:
            session_payload["model"] = model
        if provider:
            session_payload["provider"] = provider
        try:
            with self._request(
                target,
                "/api/sessions",
                session_payload,
            ):
                return
        except urllib.error.HTTPError as error:
            if error.code != 409:
                raise

    def stream(
        self, job: dict[str, Any], *, model: str | None = None, provider: str | None = None
    ):
        target = self.target(job)
        identity_hash = hashlib.sha256(
            f"{job['organization_id']}:{job['user_id']}:{job['runtime_id']}".encode()
        ).hexdigest()[:32]
        stream_payload: dict[str, Any] = {
            # multimodal_content is the content-part array attach_slack_files
            # builds for file-bearing Slack messages (same shape dashboard
            # chat sends via lib/hermes/chat-multimodal.ts); plain turns keep
            # sending a bare string.
            "message": job.get("multimodal_content") or job.get("input_content") or job["message"],
        }
        if model:
            stream_payload["model"] = model
        if provider:
            stream_payload["provider"] = provider
        body = json.dumps(stream_payload, separators=(",", ":")).encode()
        request = urllib.request.Request(
            f"{self.profile_url(target)}/api/sessions/"
            f"{urllib.parse.quote(job['session_id'], safe='')}/chat/stream",
            data=body,
            method="POST",
        )
        request.add_header("Authorization", f"Bearer {target.api_key}")
        request.add_header(
            "X-Hermes-Session-Key",
            f"hub:{job['workspace_mode']}:{identity_hash}",
        )
        request.add_header("Content-Type", "application/json")
        request.add_header("Accept", "text/event-stream")
        # Bounds a *silent* stream: one socket read with no bytes at all dies
        # after the idle window. A stream that keeps delivering frames (even
        # keepalive lines) re-arms this read — the frame-level idle check in
        # frames() is what distinguishes real progress from a stuck spin.
        return urllib.request.urlopen(request, timeout=runtime_stream_idle())

    @staticmethod
    def _personal_import_query_command(target: RuntimeTarget, job: dict[str, Any]) -> list[str]:
        """Read-only queries over the Know Yourself archive inside the container.

        The personal_import package is installed under /opt/data/.hub by the
        import job handler (personal_import_job.py); queries are useless until
        at least one import has run, in which case the CLI just reports an
        empty archive.
        """
        if not target.container_ref:
            raise RuntimeError("Personal import queries are not installed for this runtime")
        operation = str(job.get("operation") or "")
        if operation not in {
            "search", "stats", "conversation", "memories", "graph",
            "memory_update", "memory_delete",
        }:
            raise RuntimeError("Unsupported personal import operation")
        request = job.get("request")
        if not isinstance(request, dict):
            raise RuntimeError("Invalid personal import request")
        # Broker operation names differ from the CLI subcommands for memory
        # writes; without this mapping every edit/hide/delete ran
        # "personal_import memory_update" and failed with "unknown command".
        cli_operation = {
            "memory_update": "update-memory",
            "memory_delete": "delete-memory",
        }.get(operation, operation)
        command = [
            "docker", "exec",
            "--user", "10000:10000",
            "--env", f"PYTHONPATH={PERSONAL_IMPORT_HUB_DIR}",
            target.container_ref,
            "python3", "-m", "personal_import", cli_operation,
            "--data-dir", PERSONAL_IMPORT_DATA_DIR,
        ]
        if operation == "search":
            query = str(request.get("query") or "").strip()
            if not query or len(query) > 200 or query.startswith("-"):
                raise RuntimeError("Invalid personal import search query")
            limit = request.get("limit", 20)
            if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 50:
                raise RuntimeError("Invalid personal import search limit")
            command.extend([query, "--limit", str(limit)])
        elif operation == "conversation":
            conv_id = str(request.get("conv_id") or "").strip()
            if not re.fullmatch(r"[0-9a-fA-F-]{32,40}", conv_id):
                raise RuntimeError("Invalid personal import conversation id")
            command.extend([conv_id])
        elif operation == "memories":
            # No extra arguments: the base command already passes --data-dir.
            pass
        elif operation == "graph":
            # No extra arguments: the base command already passes --data-dir.
            pass
        elif operation in ("memory_update", "memory_delete"):
            memory_id = str(request.get("memory_id") or "").strip()
            if not re.fullmatch(r"[0-9a-fA-F-]{36}", memory_id):
                raise RuntimeError("Invalid memory id")
            command.extend(["--id", memory_id])
            if operation == "memory_update":
                content = str(request.get("content") or "").strip()
                if content:
                    if len(content) > 2000:
                        raise RuntimeError("Memory content is too long")
                    command.extend(["--content", content])
                kind = str(request.get("kind") or "").strip()
                if kind:
                    if kind not in {"fact", "preference", "decision", "project", "other"}:
                        raise RuntimeError("Invalid memory kind")
                    command.extend(["--kind", kind])
                importance = request.get("importance")
                if importance is not None:
                    if (
                        not isinstance(importance, int)
                        or isinstance(importance, bool)
                        or not 0 <= importance <= 3
                    ):
                        raise RuntimeError("Invalid memory importance")
                    command.extend(["--importance", str(importance)])
                status = str(request.get("status") or "").strip()
                if status:
                    if status not in {"hidden", "approved"}:
                        raise RuntimeError("Invalid memory status")
                    command.extend(["--status", status])
        return command

    @staticmethod
    def _personal_import_result(operation: str, stdout: str) -> dict[str, Any]:
        try:
            payload = json.loads(stdout)
        except json.JSONDecodeError:
            raise ConnectionFailure("personal_import_invalid_output") from None
        if operation == "search":
            if not isinstance(payload, list):
                raise ConnectionFailure("personal_import_invalid_output")
            results = []
            for entry in payload[:50]:
                if not isinstance(entry, dict):
                    continue
                results.append({
                    key: entry.get(key)
                    for key in ("conv_id", "source", "title", "role", "ts", "snippet")
                })
            return {"results": results}
        if operation == "conversation":
            if not isinstance(payload, dict):
                raise ConnectionFailure("personal_import_invalid_output")
            return {"conversation": payload}
        if operation == "memories":
            if not isinstance(payload, list):
                raise ConnectionFailure("personal_import_invalid_output")
            return {"memories": payload}
        if operation == "graph":
            if not isinstance(payload, dict) or not isinstance(payload.get("entities"), list):
                raise ConnectionFailure("personal_import_invalid_output")
            return {
                "entities": payload["entities"],
                "relations": payload.get("relations") or [],
                "memories": payload.get("memories") or [],
            }
        if operation in ("memory_update", "memory_delete"):
            if not isinstance(payload, dict):
                raise ConnectionFailure("personal_import_invalid_output")
            if payload.get("error") or not (
                payload.get("id") and (payload.get("deleted") or payload.get("content"))
            ):
                raise ConnectionFailure(payload.get("error") or "personal_import_memory_failed")
            return {operation: payload}
        if not isinstance(payload, dict):
            raise ConnectionFailure("personal_import_invalid_output")
        sources = payload.get("sources")
        total_chars = payload.get("total_chars")
        approx_tokens = payload.get("approx_tokens")
        return {
            "stats": {
                "approx_tokens": approx_tokens if isinstance(approx_tokens, int) else 0,
                "sources": sources if isinstance(sources, dict) else {},
                "total_chars": total_chars if isinstance(total_chars, int) else 0,
            },
        }

    def run_personal_import_query(self, job: dict[str, Any]) -> dict[str, Any]:
        target = self.target(job)
        operation = str(job.get("operation") or "")
        # The know-yourself store is created by root-rolled migration scripts
        # on first boot, so it can be root-owned read-only for uid 10000.
        # Writes (edit/delete/sync) first make the store writable — an
        # idempotent chown that costs one exec and never touches other data.
        if operation in ("memory_update", "memory_delete"):
            self._ensure_import_store_writable(target)
        completed = subprocess.run(
            self._personal_import_query_command(target, job),
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
        )
        if completed.returncode != 0:
            detail = " ".join(completed.stderr.strip().split())[:400]
            print(
                f"personal_import_query_failed rc={completed.returncode} detail={detail}",
                flush=True,
            )
            raise ConnectionFailure("personal_import_unavailable")
        return self._personal_import_result(str(job.get("operation") or ""), completed.stdout)

    def _ensure_import_store_writable(self, target: RuntimeTarget) -> None:
        """chown the know-yourself store to the runtime user before a write."""
        if not target.container_ref:
            return
        with KANBAN_CLI_LOCK:
            subprocess.run(
                [
                    self.python_bin, "exec",
                    "--user", "0:0",
                    target.container_ref,
                    "chown", "-R", "10000:10000", "/opt/data/knowyourself",
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )

    def _profile_memory_command(self, target: RuntimeTarget, job: dict[str, Any]) -> list[str]:
        """Read a profile's MEMORY.md / USER.md / config essentials directly
        from the container — the personal trust domain, no Supabase mirror."""
        if not target.container_ref:
            raise RuntimeError("Profile memory read is not installed for this runtime")
        request = job.get("request")
        if not isinstance(request, dict):
            raise RuntimeError("Invalid profile memory request")
        profile = str(request.get("profile") or "default").strip()
        if profile != "default" and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", profile):
            raise RuntimeError("Invalid profile name")
        script = (
            "import json,pathlib,sys,time\n"
            "try:\n"
            "  import yaml\n"
            "except Exception:\n"
            "  yaml=None\n"
            "base=pathlib.Path(sys.argv[1]); profile=sys.argv[2]\n"
            "def read(p):\n"
            "  try: return (base/p).read_text(encoding='utf-8',errors='replace')\n"
            "  except OSError: return ''\n"
            "memory=read('memories/MEMORY.md'); user=read('memories/USER.md')\n"
            "config={}\n"
            "raw_cfg=read('config.yaml')\n"
            "if yaml is not None and raw_cfg.strip():\n"
            "  try:\n"
            "    parsed=yaml.safe_load(raw_cfg)\n"
            "    if isinstance(parsed,dict): config=parsed\n"
            "  except Exception: pass\n"
            "mem_section=config.get('memory') if isinstance(config.get('memory'),dict) else {}\n"
            "curator=mem_section.get('curator') if isinstance(mem_section.get('curator'),dict) else (config.get('curator') if isinstance(config.get('curator'),dict) else {})\n"
            "def limit(key):\n"
            "  v=mem_section.get(key)\n"
            "  return v if isinstance(v,int) and not isinstance(v,bool) and v>0 else None\n"
            "mtime=''\n"
            "try:\n"
            "  mtime=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime((base/'memories/MEMORY.md').stat().st_mtime))\n"
            "except OSError: pass\n"
            "print(json.dumps({'profile':profile,'memory_content':memory,'user_content':user,"
            "'memory_chars':len(memory),'user_chars':len(user),"
            "'memory_char_limit':limit('memory_char_limit'),'user_char_limit':limit('user_char_limit'),"
            "'curator':{k:curator[k] for k in ('enabled','interval_hours','backup_keep') if k in curator},"
            "'synced_at':mtime},ensure_ascii=False))\n"
        )
        return [
            "docker", "exec",
            "--user", "10000:10000",
            target.container_ref,
            "/opt/hermes/.venv/bin/python3", "-c", script,
            "/opt/data" if profile == "default" else f"/opt/data/profiles/{profile}",
            profile,
        ]

    def run_profile_memory_read(self, job: dict[str, Any]) -> dict[str, Any]:
        target = self.target(job)
        completed = subprocess.run(
            self._profile_memory_command(target, job),
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
        )
        if completed.returncode != 0:
            detail = " ".join(completed.stderr.strip().split())[:400]
            print(f"profile_memory_read_failed rc={completed.returncode} detail={detail}", flush=True)
            raise ConnectionFailure("profile_memory_unavailable")
        try:
            payload = json.loads(completed.stdout)
        except json.JSONDecodeError:
            raise ConnectionFailure("profile_memory_invalid_output") from None
        if not isinstance(payload, dict):
            raise ConnectionFailure("profile_memory_invalid_output")
        return {"profile_memory": payload}

    def _profile_notebooks_command(self, target: RuntimeTarget, job: dict[str, Any]) -> list[str]:
        """List (and optionally read) a profile's notebooks/*.md.

        An agent that accumulates knowledge — a librarian collecting links, a
        researcher keeping a running brief — needs somewhere durable to write
        that is not MEMORY.md, which the curator compresses and caps. Notebooks
        are plain markdown the agent owns; the Hub only ever reads them.
        """
        if not target.container_ref:
            raise RuntimeError("Profile notebook read is not installed for this runtime")
        request = job.get("request")
        if not isinstance(request, dict):
            raise RuntimeError("Invalid profile notebook request")
        profile = str(request.get("profile") or "default").strip()
        if profile != "default" and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", profile):
            raise RuntimeError("Invalid profile name")
        name = str(request.get("name") or "").strip()
        # One path segment of a known shape: no separators, no traversal.
        if name and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,95}\.md", name):
            raise RuntimeError("Invalid notebook name")
        script = (
            "import json,pathlib,sys,time\n"
            "base=pathlib.Path(sys.argv[1]); want=sys.argv[2]\n"
            "root=base/'notebooks'\n"
            "MAX=256*1024\n"
            "items=[]\n"
            "try:\n"
            "  paths=sorted(p for p in root.iterdir() if p.is_file() and p.suffix=='.md')\n"
            "except OSError:\n"
            "  paths=[]\n"
            "for p in paths[:50]:\n"
            "  try: st=p.stat()\n"
            "  except OSError: continue\n"
            "  body=''\n"
            "  if want and p.name==want:\n"
            "    try: body=p.read_text(encoding='utf-8',errors='replace')[:MAX]\n"
            "    except OSError: body=''\n"
            "  items.append({'name':p.name,'bytes':st.st_size,"
            "'updated_at':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime(st.st_mtime)),"
            "'content':body})\n"
            "print(json.dumps({'notebooks':items},ensure_ascii=False))\n"
        )
        return [
            "docker", "exec",
            "--user", "10000:10000",
            target.container_ref,
            "/opt/hermes/.venv/bin/python3", "-c", script,
            "/opt/data" if profile == "default" else f"/opt/data/profiles/{profile}",
            name,
        ]

    def run_profile_notebooks_read(self, job: dict[str, Any]) -> dict[str, Any]:
        target = self.target(job)
        completed = subprocess.run(
            self._profile_notebooks_command(target, job),
            check=False,
            capture_output=True,
            text=True,
            timeout=45,
        )
        if completed.returncode != 0:
            detail = (completed.stderr or "").strip()[:200]
            print(f"profile_notebooks_read_failed rc={completed.returncode} detail={detail}", flush=True)
            raise ConnectionFailure("profile_notebooks_unavailable")
        try:
            payload = json.loads((completed.stdout or "").strip() or "{}")
        except json.JSONDecodeError:
            raise ConnectionFailure("profile_notebooks_invalid_output") from None
        if not isinstance(payload, dict):
            raise ConnectionFailure("profile_notebooks_invalid_output")
        return {"profile_notebooks": payload}

    def run_connection(self, job: dict[str, Any]) -> dict[str, Any]:
        """Personal read-side operations the Hub asks a container to perform.

        App connectivity itself is not here: apps are connected through Composio
        (lib/composio/*, personal_composio_broker.py), which needs no container
        exec at all. What remains are reads over data that only exists inside
        the container — the Know Yourself archive, profile memory, notebooks.
        """
        provider = job.get("provider")
        if provider == "personal_import":
            return self.run_personal_import_query(job)
        if provider == "profile_memory":
            return self.run_profile_memory_read(job)
        if provider == "profile_notebooks":
            return self.run_profile_notebooks_read(job)
        raise ConnectionFailure("unsupported_connection_provider")


    @staticmethod
    def _lifecycle_command(target: RuntimeTarget, profile: str, *args: str) -> list[str]:
        if not target.container_ref:
            raise RuntimeError("Lifecycle control is not installed for this runtime")
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", profile):
            raise RuntimeError("Invalid runtime lifecycle profile")
        home = "/opt/data" if profile == "default" else f"/opt/data/profiles/{profile}"
        return [
            "docker", "exec", "-i",
            "--user", "10000:10000",
            "--env", f"HERMES_HOME={home}",
            target.container_ref,
            "hermes", *args,
        ]

    def run_lifecycle_control(self, job: dict[str, Any]) -> dict[str, Any]:
        """Pause/resume/retire/delete this profile's Hermes work using argv-only
        CLI calls.

        ``delete`` is the permanent step after ``archive``: the profile's
        remaining board cards are archived, then the whole profile is removed
        with upstream's own ``hermes profile delete`` (tombstone, stop bound
        backends, rmtree — config, keys, memories, sessions, skills, cron). The
        default profile is never deletable this way; it is the runtime itself.
        """
        target = self.target(job)
        action = job.get("action")
        installation_id = job.get("installation_id")
        profile = job.get("profile")
        if action not in {"pause", "resume", "archive", "delete"}:
            raise RuntimeError("Unsupported lifecycle control action")
        if not isinstance(installation_id, str) or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", installation_id, re.I):
            raise RuntimeError("Invalid lifecycle installation")
        if not isinstance(profile, str):
            raise RuntimeError("Invalid lifecycle profile")
        if action == "delete" and profile == "default":
            raise RuntimeError("The default profile cannot be deleted")

        def invoke(*args: str, timeout: int = 30) -> subprocess.CompletedProcess[str]:
            completed = subprocess.run(
                self._lifecycle_command(target, profile, *args),
                check=False,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            if completed.returncode != 0:
                raise RuntimeError("Hermes lifecycle command failed")
            return completed

        if action == "delete":
            # Cards live in the shared board, not the profile tree, so they
            # outlive the rmtree: archive whatever is still assigned. "cannot
            # archive" is the CLI's word for a card already archived/terminal.
            board = invoke("kanban", "list", "--json")
            try:
                tasks = json.loads(board.stdout)
            except json.JSONDecodeError as error:
                raise RuntimeError("Hermes kanban list returned invalid JSON") from error
            if not isinstance(tasks, list):
                raise RuntimeError("Hermes kanban list returned invalid tasks")
            for task in tasks:
                if not isinstance(task, dict) or task.get("assignee") != profile:
                    continue
                if task.get("status") == "archived":
                    continue
                task_id = task.get("id")
                if not isinstance(task_id, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", task_id):
                    raise RuntimeError("Hermes kanban list returned invalid task id")
                archived = subprocess.run(
                    self._lifecycle_command(target, profile, "kanban", "archive", task_id),
                    check=False, capture_output=True, text=True, timeout=30,
                )
                if archived.returncode != 0 and "cannot archive" not in (archived.stderr or ""):
                    raise RuntimeError("Hermes lifecycle command failed")
            # The delete itself runs as the default profile: upstream resolves
            # the target by name and refuses to delete the home it runs from.
            completed = subprocess.run(
                self._lifecycle_command(target, "default", "profile", "delete", profile, "--yes"),
                check=False,
                capture_output=True,
                text=True,
                timeout=120,
            )
            already_gone = completed.returncode != 0 and "does not exist" in (
                (completed.stdout or "") + (completed.stderr or "")
            )
            if completed.returncode != 0 and not already_gone:
                raise RuntimeError("Hermes profile delete failed")
            return {
                "status": "deleted",
                "scheduled_work_blocked": True,
                "profile_removed": not already_gone,
            }

        listed = invoke("cron", "list", "--json")
        try:
            jobs = json.loads(listed.stdout)
        except json.JSONDecodeError as error:
            raise RuntimeError("Hermes cron list returned invalid JSON") from error
        if not isinstance(jobs, list):
            raise RuntimeError("Hermes cron list returned invalid jobs")
        for entry in jobs:
            job_id = entry.get("id") if isinstance(entry, dict) else None
            enabled = entry.get("enabled") if isinstance(entry, dict) else None
            if not isinstance(job_id, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", job_id):
                raise RuntimeError("Hermes cron list returned invalid job id")
            if not isinstance(enabled, bool):
                raise RuntimeError("Hermes cron list returned invalid job state")
            if (action in {"pause", "archive"} and enabled) or (action == "resume" and not enabled):
                invoke("cron", "pause" if action in {"pause", "archive"} else "resume", job_id)
        if action == "archive":
            board = invoke("kanban", "list", "--json")
            try:
                tasks = json.loads(board.stdout)
            except json.JSONDecodeError as error:
                raise RuntimeError("Hermes kanban list returned invalid JSON") from error
            if not isinstance(tasks, list):
                raise RuntimeError("Hermes kanban list returned invalid tasks")
            for task in tasks:
                if not isinstance(task, dict) or task.get("assignee") != profile:
                    continue
                task_id = task.get("id")
                if not isinstance(task_id, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", task_id):
                    raise RuntimeError("Hermes kanban list returned invalid task id")
                invoke("kanban", "archive", task_id)
        return {
            "status": "archived" if action == "archive" else f"{action}d",
            "scheduled_work_blocked": action in {"pause", "archive"},
        }

    @staticmethod
    def _company_connection_command(
        target: RuntimeTarget,
        job: dict[str, Any],
    ) -> tuple[list[str], str | None]:
        if not target.container_ref:
            raise RuntimeError("Company integration control is not installed for this runtime")
        provider = str(job.get("provider") or "")
        if provider not in {"github", "notion", "intercom"}:
            raise RuntimeError("Unsupported Company integration provider")
        operation = str(job.get("operation") or "")
        if operation not in {"status", "authorize_start", "authorize_complete", "connect_token", "set_enabled", "revoke"}:
            raise RuntimeError("Unsupported Company integration operation")
        request = job.get("request")
        if not isinstance(request, dict):
            raise RuntimeError("Invalid Company integration request")

        command = [
            "docker", "exec", "-i",
            "--user", "10000:10000",
            "--env", "HERMES_HOME=/opt/data",
            target.container_ref,
            "python", "/opt/data/.hub/company_integration_helper.py",
            operation, "--provider", provider,
        ]
        stdin: str | None = None
        if operation == "authorize_start":
            redirect_uri = str(request.get("redirect_uri") or "")
            parsed = urllib.parse.urlparse(redirect_uri)
            local_http = parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost"}
            if len(redirect_uri) > 2048 or (parsed.scheme != "https" and not local_http) or not parsed.netloc:
                raise RuntimeError("Invalid Company OAuth authorization request")
            command.extend(["--redirect-uri", redirect_uri])
        elif operation == "authorize_complete":
            callback_url = str(request.get("callback_url") or "")
            parsed = urllib.parse.urlparse(callback_url)
            local_http = parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost"}
            if len(callback_url) > 10000 or (parsed.scheme != "https" and not local_http) or not parsed.netloc:
                raise RuntimeError("Invalid Company OAuth callback request")
            command.extend(["--callback-url", callback_url])
        elif operation == "connect_token":
            token = request.get("token")
            if not isinstance(token, str) or not 20 <= len(token) <= 4096 or any(character.isspace() for character in token):
                raise RuntimeError("Invalid provider access token")
            stdin = json.dumps({"token": token}, separators=(",", ":"))
        elif operation == "set_enabled":
            enabled = request.get("enabled")
            if not isinstance(enabled, bool):
                raise RuntimeError("Invalid Company integration enabled state")
            stdin = json.dumps({"enabled": enabled}, separators=(",", ":"))
        return command, stdin

    def run_company_connection(self, job: dict[str, Any]) -> dict[str, Any]:
        target = self.target(job)
        command, stdin = self._company_connection_command(target, job)
        timeout = 100 if job.get("operation") == "authorize_complete" else 55
        completed = subprocess.run(
            command,
            input=stdin,
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        lines = [line.strip() for line in completed.stdout.splitlines() if line.strip()]
        payload: dict[str, Any] = {}
        if lines:
            try:
                candidate = json.loads(lines[-1])
                if isinstance(candidate, dict):
                    payload = candidate
            except json.JSONDecodeError:
                pass
        if completed.returncode != 0:
            raw_code = str(payload.get("error") or "connection_operation_failed")
            code = raw_code if re.fullmatch(r"[a-z0-9_]{1,80}", raw_code) else "connection_operation_failed"
            raise ConnectionFailure(code)

        result: dict[str, Any] = {}
        if isinstance(payload.get("connected"), bool):
            result["connected"] = payload["connected"]
        if payload.get("health") in {"healthy", "reauthorize_required", "disconnected", "disabled"}:
            result["health"] = payload["health"]
        if isinstance(payload.get("enabled"), bool):
            result["enabled"] = payload["enabled"]
        checked_at = payload.get("checked_at")
        if isinstance(checked_at, str) and len(checked_at) <= 64:
            result["checked_at"] = checked_at
        tool_count = payload.get("tool_count")
        if isinstance(tool_count, int) and 0 <= tool_count <= 1000:
            result["tool_count"] = tool_count
        authorization_url = payload.get("authorization_url")
        if isinstance(authorization_url, str) and len(authorization_url) <= 10000:
            parsed = urllib.parse.urlparse(authorization_url)
            if parsed.scheme == "https" and parsed.netloc:
                result["authorization_url"] = authorization_url
        if job.get("operation") == "authorize_start" and "authorization_url" not in result:
            raise ConnectionFailure("authorization_url_missing")
        return result


def _first_str(source: dict[str, Any], keys: tuple[str, ...]) -> str:
    for key in keys:
        value = source.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


class RoutinesSync:
    """Mirror each container's real cron scheduler into runtime_agent_routines.

    Sibling to the chat/connection processing paths: on the poll loop the worker
    runs `hermes cron list --json` inside every container it serves, normalizes
    the rows, and pushes a full snapshot through sync_runtime_agent_routines. The
    runtime is the source of truth -- a routine created by chat appears on the
    next sync with no Hub action, and one deleted in the container disappears.
    """

    # After this many consecutive failures for one runtime, back off to one
    # attempt per hour instead of every sync so a permanently-stale target can't
    # spam the journal (or Slack) forever -- the counter resets on any success.
    failure_limit = 10
    backoff_seconds = 3600.0

    def __init__(self, bridge: SupabaseBridge, interval_seconds: float = 60.0) -> None:
        self.bridge = bridge
        self.interval_seconds = interval_seconds
        self._last_sync = 0.0
        self._failures: dict[str, int] = {}
        self._suspended_until: dict[str, float] = {}
        # routine_id -> display name per runtime, retained so PersonalNotifier
        # can title "Routine finished: <name>" without another cron read.
        self.names: dict[str, dict[str, str]] = {}

    def due(self) -> bool:
        return time.monotonic() - self._last_sync >= self.interval_seconds

    def registered_profiles(self, target: RuntimeTarget) -> list[str]:
        rows = self.bridge.rest("rpc/list_runtime_execution_profiles", method="POST",
                                payload={"target_runtime_id": target.runtime_id})
        if not isinstance(rows, list):
            raise RuntimeError("Registered profiles unavailable")
        profiles = {"default"}
        for row in rows:
            if isinstance(row, dict) and row.get("status") == "active":
                profiles.add(ProfileScope(row.get("profile")).name)
        return sorted(profiles)

    @staticmethod
    def scoped_target(target: RuntimeTarget, profile: str) -> RuntimeTarget:
        scoped = copy.copy(target)
        scoped.cron_profile = ProfileScope(profile).name
        return scoped

    @staticmethod
    def _routine_command(target: RuntimeTarget) -> list[str]:
        scope = ProfileScope(getattr(target, "cron_profile", "default"))
        script = PIN_DIRECTORY_SCRIPT + """
import json, sys
try:
    home_fd = pin_directory(sys.argv[1])
except OSError:
    sys.stderr.write('Profile home unavailable'); sys.exit(2)
try:
    cron_fd = os.open('cron', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=home_fd)
    fd = os.open('jobs.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=cron_fd)
except FileNotFoundError:
    print('{"jobs": []}'); sys.exit(0)
if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('Unsafe scheduler store')
with os.fdopen(fd, encoding='utf-8') as store:
    data = store.read(4 * 1024 * 1024 + 1)
if len(data) > 4 * 1024 * 1024: raise ValueError('Scheduler store too large')
print(data)
"""
        return ["docker", "exec", "--user", "10000:10000", "--env",
                f"HERMES_HOME={scope.home}", target.container_ref,
                "python", "-c", script, scope.home]

    def _read_cron(self, target: RuntimeTarget) -> str:
        completed = subprocess.run(
            self._routine_command(target),
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if completed.returncode != 0:
            # A runtime that has never created a scheduled job has no store
            # file at all — that is "no routines", not a sync failure.
            if "No such file" in completed.stderr:
                return ""
            detail = " ".join(completed.stderr.strip().split())[:200]
            raise RuntimeError(f"cron list failed rc={completed.returncode} detail={detail}")
        return completed.stdout

    @staticmethod
    def parse_routines(stdout: str, *, strict: bool = False) -> list[dict[str, Any]]:
        text = stdout.strip()
        if not text:
            return []
        rows: Any = None
        try:
            rows = json.loads(text)
        except json.JSONDecodeError:
            if strict:
                raise ValueError("invalid scheduler store JSON")
            # Tolerate a trailing non-JSON banner by retrying the last line.
            for line in reversed(text.splitlines()):
                line = line.strip()
                if not line:
                    continue
                try:
                    rows = json.loads(line)
                except json.JSONDecodeError:
                    continue
                break
        if isinstance(rows, dict):
            for key in ("routines", "jobs", "crons", "items"):
                if isinstance(rows.get(key), list):
                    rows = rows[key]
                    break
        if not isinstance(rows, list):
            if strict:
                raise ValueError("invalid scheduler store shape")
            return []
        normalized: list[dict[str, Any]] = []
        for raw in rows:
            routine = RoutinesSync.normalize(raw)
            if routine is not None:
                normalized.append(routine)
            elif strict:
                raise ValueError("invalid scheduler entry")
        return normalized

    @staticmethod
    def normalize(raw: Any) -> dict[str, Any] | None:
        if not isinstance(raw, dict):
            return None
        routine_id = _first_str(raw, ("routine_id", "id", "name"))
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", routine_id):
            return None
        interval = _first_str(raw, ("interval",))
        kind_hint = _first_str(raw, ("schedule_kind", "kind"))
        schedule_kind = "interval" if (kind_hint == "interval" or interval) else "cron"
        schedule_display = _first_str(
            raw, ("schedule_display", "schedule", "cron", "expression", "interval")
        )
        enabled = True
        if isinstance(raw.get("enabled"), bool):
            enabled = raw["enabled"]
        elif isinstance(raw.get("disabled"), bool):
            enabled = not raw["disabled"]
        last_run_ok: bool | None = None
        if isinstance(raw.get("last_run_ok"), bool):
            last_run_ok = raw["last_run_ok"]
        else:
            status = _first_str(raw, ("last_status", "last_run_status", "status"))
            if status in {"ok", "success", "succeeded"}:
                last_run_ok = True
            elif status in {"error", "failed", "failure"}:
                last_run_ok = False
        routine: dict[str, Any] = {
            "routine_id": routine_id,
            # Bounded to match runtime_agent_routines.name check(<=200): an
            # over-long name would otherwise fail the whole sync RPC insert.
            "name": (_first_str(raw, ("name", "title")) or routine_id)[:200],
            "schedule_kind": schedule_kind,
            "schedule_display": schedule_display[:200],
            "enabled": enabled,
        }
        delivery = _first_str(raw, ("deliver", "deliver_to", "delivery", "delivery_target"))
        if delivery:
            routine["delivery_target"] = delivery[:200]
        for source_key, target_key in (
            ("next_run_at", "next_run_at"),
            ("next_run", "next_run_at"),
            ("last_run_at", "last_run_at"),
            ("last_run", "last_run_at"),
        ):
            value = _first_str(raw, (source_key,))
            if value and target_key not in routine:
                routine[target_key] = value
        if last_run_ok is not None:
            routine["last_run_ok"] = last_run_ok
        return routine

    def collect(self, target: RuntimeTarget, *, strict: bool = False) -> list[dict[str, Any]]:
        return [{**row, "profile": getattr(target, "cron_profile", "default")}
                for row in self.parse_routines(self._read_cron(target), strict=strict)]

    def _record_failure(self, runtime_id: str, error: BaseException) -> None:
        count = self._failures.get(runtime_id, 0) + 1
        self._failures[runtime_id] = count
        detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:200]
        print(
            f"routine_sync_failed runtime={runtime_id[:8]} count={count} detail={detail}",
            flush=True,
        )
        if count >= self.failure_limit:
            self._suspended_until[runtime_id] = time.monotonic() + self.backoff_seconds
        if count == self.failure_limit:
            print(f"routine_sync_suspended runtime={runtime_id[:8]} after={count}", flush=True)
            ops_notify("routine_sync_suspended", f"runtime={runtime_id[:8]} failed {count}x")

    def sync_all(self, runtime: HermesRuntime) -> None:
        self._last_sync = time.monotonic()
        for runtime_id, target in runtime.targets.items():
            # Loopback-only targets without container control can't be exec'd.
            if target.container_ref is None:
                continue
            if time.monotonic() < self._suspended_until.get(runtime_id, 0.0):
                continue
            try:
                routines = self.collect(target, strict=True)
                self.names[runtime_id] = {
                    str(routine["routine_id"]): str(routine.get("name") or routine["routine_id"])
                    for routine in routines
                    if routine.get("routine_id")
                }
                self.bridge.sync_agent_routines(runtime_id, routines)
                for profile in self.registered_profiles(target):
                    if profile == "default": continue
                    scoped = self.scoped_target(target, profile)
                    try:
                        profile_rows = self.collect(scoped, strict=True)
                        self.bridge.sync_agent_routines(runtime_id, profile_rows, profile)
                    except Exception as error:
                        self._record_failure(f"{runtime_id}:{profile}", error)
            except BaseException as error:
                # One stuck container must not block routines for the others.
                self._record_failure(runtime_id, error)
            else:
                self._failures.pop(runtime_id, None)
                self._suspended_until.pop(runtime_id, None)


class ConnectionFailure(RuntimeError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class CompanyConfigApplier:
    def __init__(self) -> None:
        raw_path = os.environ.get("HERMES_COMPANY_CONFIG_PATH", "").strip()
        candidate = pathlib.Path(raw_path) if raw_path else None
        if candidate is not None and candidate.is_symlink():
            raise RuntimeError("Company configuration path must not be a symlink")
        self.path = candidate.resolve() if candidate is not None else None
        if self.path is not None:
            if self.path.name != "config.yaml" or self.path.parent == pathlib.Path("/"):
                raise RuntimeError("HERMES_COMPANY_CONFIG_PATH must target an explicit config.yaml")
            if not self.path.is_file() or self.path.is_symlink():
                raise RuntimeError("Company configuration path must be a regular file")

    @property
    def configured(self) -> bool:
        return self.path is not None

    @staticmethod
    def _object(value: Any, name: str) -> dict[str, Any]:
        if not isinstance(value, dict):
            raise RuntimeError(f"Invalid Company Brain {name} configuration")
        return value

    @staticmethod
    def _integer(value: Any, minimum: int, maximum: int, name: str) -> int:
        if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
            raise RuntimeError(f"Invalid Company Brain {name}")
        return value

    @staticmethod
    def _choice(value: Any, allowed: set[str], name: str) -> str:
        if not isinstance(value, str) or value not in allowed:
            raise RuntimeError(f"Invalid Company Brain {name}")
        return value

    def merge(self, current: dict[str, Any], desired: Any) -> dict[str, Any]:
        root = self._object(desired, "root")
        model = self._object(root.get("model"), "model")
        agent = self._object(root.get("agent"), "agent")
        delegation = self._object(root.get("delegation"), "delegation")
        memory = self._object(root.get("memory"), "memory")
        safety = self._object(root.get("safety"), "safety")
        runtime = self._object(root.get("runtime"), "runtime")

        default_model = model.get("default")
        if not isinstance(default_model, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}", default_model):
            raise RuntimeError("Invalid Company Brain default model")
        fallback_providers = model.get("fallback_providers")
        if not isinstance(fallback_providers, list) or len(fallback_providers) > 8 or any(
            not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,39}", value)
            for value in fallback_providers
        ):
            raise RuntimeError("Invalid Company Brain fallback providers")
        toolsets = runtime.get("toolsets")
        if not isinstance(toolsets, list) or len(toolsets) > 30 or any(
            not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", value)
            for value in toolsets
        ):
            raise RuntimeError("Invalid Company Brain toolsets")

        merged = dict(current)
        merged["model"] = {
            **self._object(merged.get("model", {}), "existing model"),
            "default": default_model,
        }
        merged["model_context_length"] = self._integer(model.get("context_length"), 4096, 2_000_000, "context length")
        merged["fallback_providers"] = fallback_providers
        merged["agent"] = {
            **self._object(merged.get("agent", {}), "existing agent"),
            "max_turns": self._integer(agent.get("max_turns"), 1, 200, "maximum turns"),
            "service_tier": self._choice(agent.get("service_tier"), {"default", "flex", "priority"}, "service tier"),
        }
        merged["delegation"] = {
            **self._object(merged.get("delegation", {}), "existing delegation"),
            "orchestrator_enabled": True,
            "max_concurrent_children": self._integer(delegation.get("max_concurrent_children"), 1, 3, "child concurrency"),
            "max_iterations": self._integer(delegation.get("max_iterations"), 1, 100, "delegation iterations"),
            "max_spawn_depth": 1,
            "reasoning_effort": self._choice(delegation.get("reasoning_effort"), {"low", "medium", "high"}, "reasoning effort"),
            "subagent_auto_approve": False,
        }
        if memory.get("provider") != "native" or not isinstance(memory.get("enabled"), bool):
            raise RuntimeError("Invalid Company Brain memory policy")
        compression_threshold = memory.get("compression_threshold")
        if isinstance(compression_threshold, bool) or not isinstance(compression_threshold, (int, float)) or not 0.5 <= compression_threshold <= 0.95:
            raise RuntimeError("Invalid Company Brain compression threshold")
        merged["memory"] = {
            **self._object(merged.get("memory", {}), "existing memory"),
            "memory_enabled": memory["enabled"],
            "provider": "native",
        }
        merged["compression"] = {
            **self._object(merged.get("compression", {}), "existing compression"),
            "enabled": bool(memory.get("compression_enabled")),
            "protect_last_n": self._integer(memory.get("protect_last_n"), 1, 50, "protected messages"),
            "threshold": float(compression_threshold),
        }
        merged["approvals"] = {
            **self._object(merged.get("approvals", {}), "existing approvals"),
            "mode": self._choice(safety.get("approval_mode"), {"manual", "always", "off"}, "approval mode"),
        }
        if not isinstance(safety.get("allow_private_urls"), bool) or not isinstance(safety.get("checkpoints_enabled"), bool):
            raise RuntimeError("Invalid Company Brain safety policy")
        if safety.get("redact_secrets") is not True:
            raise RuntimeError("Secret redaction cannot be disabled")
        merged["security"] = {
            **self._object(merged.get("security", {}), "existing security"),
            "allow_private_urls": safety["allow_private_urls"],
            "redact_secrets": True,
        }
        merged["checkpoints"] = {
            **self._object(merged.get("checkpoints", {}), "existing checkpoints"),
            "enabled": safety["checkpoints_enabled"],
        }
        modal_image = runtime.get("modal_image")
        if not isinstance(modal_image, str) or len(modal_image) > 240:
            raise RuntimeError("Invalid Company Brain Modal image")
        merged["terminal"] = {
            **self._object(merged.get("terminal", {}), "existing terminal"),
            "backend": self._choice(runtime.get("terminal_backend"), {"local", "docker", "modal", "daytona"}, "terminal backend"),
            "cwd": "/opt/data/workspace",
            "modal_image": modal_image,
            "timeout": self._integer(runtime.get("terminal_timeout_seconds"), 5, 900, "terminal timeout"),
        }
        merged["tool_output"] = {
            **self._object(merged.get("tool_output", {}), "existing tool output"),
            "max_bytes": self._integer(runtime.get("tool_output_max_bytes"), 16_384, 5_000_000, "tool output limit"),
        }
        merged["toolsets"] = toolsets
        platforms = self._object(merged.get("platforms", {}), "existing platforms")
        api_server = self._object(platforms.get("api_server", {}), "existing API server")
        merged["platforms"] = {
            **platforms,
            "api_server": {**api_server, "enabled": True},
        }
        # Optional in schema_version 1 so payloads from before the 2026-08-07
        # session-hygiene baseline keep applying unchanged; when a section is
        # absent the runtime keeps whatever it has. Key names are pinned by
        # CONFIG_CONTRACT in upstream_contract.py.
        sessions = root.get("sessions")
        if sessions is not None:
            sessions = self._object(sessions, "sessions")
            timeout = self._integer(sessions.get("gateway_timeout_seconds"), 60, 7200, "gateway timeout")
            warning = self._integer(sessions.get("gateway_timeout_warning_seconds"), 0, 3600, "gateway timeout warning")
            if warning >= timeout:
                raise RuntimeError("Gateway timeout warning must fire before the timeout")
            if not isinstance(sessions.get("reset_notify"), bool):
                raise RuntimeError("Invalid Company Brain session reset notify flag")
            merged["agent"] = {
                **merged["agent"],
                "gateway_timeout": timeout,
                "gateway_timeout_warning": warning,
                "gateway_notify_interval": self._integer(sessions.get("notify_interval_seconds"), 0, 3600, "notify interval"),
                "api_max_retries": self._integer(sessions.get("api_max_retries"), 0, 5, "API retry limit"),
            }
            merged["session_reset"] = {
                **self._object(merged.get("session_reset", {}), "existing session reset"),
                "mode": self._choice(sessions.get("reset_mode"), {"daily", "idle", "both", "none"}, "session reset mode"),
                "idle_minutes": self._integer(sessions.get("reset_idle_minutes"), 15, 10080, "session reset idle minutes"),
                "notify": sessions["reset_notify"],
            }
        display = root.get("display")
        if display is not None:
            display = self._object(display, "display")
            if not isinstance(display.get("interim_assistant_messages"), bool):
                raise RuntimeError("Invalid Company Brain interim assistant messages flag")
            merged["display"] = {
                **self._object(merged.get("display", {}), "existing display"),
                "interim_assistant_messages": display["interim_assistant_messages"],
                "tool_progress": self._choice(display.get("tool_progress"), {"off", "new", "all", "verbose", "log"}, "tool progress mode"),
                "background_process_notifications": self._choice(
                    display.get("background_process_notifications"), {"all", "result", "error", "off"}, "background process notifications"
                ),
            }
        return merged

    @staticmethod
    def _atomic_write(path: pathlib.Path, content: str, mode: int) -> None:
        descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
        try:
            os.fchmod(descriptor, mode)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
        except BaseException:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
            raise

    def apply(self, job: dict[str, Any], runtime: HermesRuntime) -> dict[str, Any]:
        if self.path is None:
            raise RuntimeError("Company configuration apply path is not installed")
        request = self._object(job.get("request"), "job")
        if request.get("schema_version") != 1:
            raise RuntimeError("Unsupported Company Brain configuration schema")
        original = self.path.read_text(encoding="utf-8")
        current = yaml.safe_load(original) or {}
        if not isinstance(current, dict):
            raise RuntimeError("Existing Company configuration is invalid")
        merged = self.merge(current, request.get("config"))
        rendered = yaml.safe_dump(merged, sort_keys=False, allow_unicode=True)
        mode = self.path.stat().st_mode & 0o777
        self._atomic_write(self.path, rendered, mode)
        try:
            runtime.health_target(runtime.target(job))
        except BaseException:
            self._atomic_write(self.path, original, mode)
            raise
        return {
            "config_file_updated": True,
            "runtime_health": "healthy",
            "schema_version": 1,
        }


class KanbanSync:
    """Mirrors each runtime's Kanban board into Supabase.

    `hermes kanban list --json` serialises through `_task_to_dict`, which emits
    id/title/assignee/status/priority/created_at/started_at/completed_at/result
    but *not* consecutive_failures, last_failure_error, last_heartbeat_at, or
    block_kind — those live in the table and are simply not in that view. The
    mirror keeps nullable columns for them so a richer source can fill them in
    later without a migration.

    Timestamps arrive as epoch integers and are converted here; sending them raw
    would fail the RPC's ::timestamptz casts.
    """

    # A targets file can outlive the runtime row it points at; the RPC then
    # rejects that runtime every poll forever, and the resulting 403-a-minute
    # buries every real error in the journal. After this many consecutive
    # failures a runtime is demoted to one attempt per backoff window, and a
    # single line marks the state change instead of one per minute.
    FAILURE_LIMIT = 10
    BACKOFF_SECONDS = 3600.0

    def __init__(self, clock: Any = time.monotonic, *, board: str = "default") -> None:
        self.board_scope = BoardScope(board)
        self.snapshot_times: dict[str, str] = {}
        self.python_bin = os.environ.get("DOCKER_BIN", "docker")
        self._clock = clock
        self._last_watchdog: float | None = None
        self._stuck_counts: dict[str, int] = {}
        # Hermes' own heartbeat-stale threshold is a hardcoded 1h with no
        # config knob, so this worker owns the self-healing pass instead.
        self.STUCK_MAX_STALE_SECONDS = KANBAN_STUCK_HEARTBEAT_MAX_STALE_SECONDS
        self.STUCK_MAX_CONSECUTIVE = KANBAN_STUCK_MAX_CONSECUTIVE
        self.WATCHDOG_INTERVAL_SECONDS = KANBAN_WATCHDOG_INTERVAL_SECONDS
        self._failures: dict[str, int] = {}
        self._retry_after: dict[str, float] = {}
        # The last successfully-read board per runtime, unstripped: it keeps the
        # `result` bodies that the mirror deliberately drops for personal
        # runtimes, so KanbanNotifier can put a card's outcome into the Slack
        # reply without that text ever being persisted outside the container.
        self.boards: dict[str, list[dict[str, Any]]] = {}
        # Last reported kanban write health per runtime: {runtime_id: state}.
        # Kept so an unchanged healthy board does not PATCH the runtime row
        # on every sync pass.
        self._write_health: dict[str, str] = {}
        # Last mirrored attachment list per (runtime, task): an unchanged card
        # must not re-PATCH its attachments on every sync pass.
        self._last_attachments: dict[tuple[str, str], list[dict[str, Any]]] = {}
        # Dependency edges (parent_id, child_id) per runtime, refreshed with the
        # board. `kanban list --json` serialises tasks one by one and carries no
        # links, so the bridge serves these alongside the snapshot.
        self.links: dict[str, list[tuple[str, str]]] = {}
        # Newest run outcome per task, kept for PersonalNotifier's
        # agent_run_failed events: {runtime_id: {task_id: {run_ref, status,
        # outcome, error}}}. Metadata only — no summaries.
        self.latest_runs: dict[str, dict[str, dict[str, Any]]] = {}
        # Newest completed run's summary per task, in memory only. The bridge
        # ships it in the board payload so the drawer's Result renders
        # instantly without a per-open CLI read.
        self.latest_summaries: dict[str, dict[str, str]] = {}
        # Per-task fields `kanban list --json` never serialises, read straight
        # from the container DB in one query: {runtime_id: {task_id: {body,
        # consecutive_failures, last_failure_error, last_heartbeat_at,
        # block_kind}}}. The spec body is what the drawer shows under Spec.
        self.extras: dict[str, dict[str, dict[str, Any]]] = {}
        # Change signal for the Hub's live stream: a monotonic version per
        # runtime, bumped whenever the served board payload actually changes,
        # and a condition the bridge's /v1/changes long-poll waits on.
        self.versions: dict[str, int] = {}
        self.changed = threading.Condition()
        self._waiters = 0

    def bump(self, runtime_id: str) -> int:
        """Mark the runtime's board as changed and wake every long-poll."""
        with self.changed:
            version = self.versions.get(runtime_id, 0) + 1
            self.versions[runtime_id] = version
            self.changed.notify_all()
        return version

    def wait_for_change(self, runtime_id: str, since: int, timeout: float) -> int:
        """Block until the runtime's version passes `since` or `timeout`
        elapses; returns the current version either way. Never touches the
        CLI lock, so any number of Hub tabs can wait without cost."""
        deadline = time.monotonic() + max(0.0, timeout)
        with self.changed:
            self._waiters += 1
            try:
                while self.versions.get(runtime_id, 0) <= since:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self.changed.wait(remaining)
                return self.versions.get(runtime_id, 0)
            finally:
                self._waiters -= 1

    def busy(self) -> bool:
        """True when something is moving: a running card on any board, or a
        Hub tab currently waiting for a change.

        "ready" deliberately does not count. A ready card on a dispatching
        runtime becomes running within one dispatcher tick (10s), and the next
        pass sees it; a ready card that never runs (a runtime with no
        dispatcher, an assignee that does not exist there) would otherwise pin
        the busy cadence on forever — 2026-09-07: two such cards on the company
        board kept every runtime on the 12s cadence for days, and the resulting
        back-to-back CLI boots read as a pegged CPU to the runtime doctor."""
        if self._waiters > 0:
            return True
        return any(
            task.get("status") == "running"
            for rows in self.boards.values() for task in rows
        )

    _EXTRA_COLUMNS = ("body", "consecutive_failures", "last_failure_error", "last_heartbeat_at", "block_kind")

    def read_task_extras(self, target: "RuntimeTarget") -> dict[str, dict[str, Any]] | None:
        """Body and failure fields per card, from the container DB in one
        read-only query. `select *` plus the cursor's column names, so a column
        the pinned image lacks yields None instead of a failed read. Returns
        None when the read failed so the last good map is kept."""
        if not target.container_ref:
            return None
        script = (
            "import sqlite3, json\n"
            "want = ('body','consecutive_failures','last_failure_error','last_heartbeat_at','block_kind')\n"
            "out = {}\n"
            "try:\n"
            f"    c = sqlite3.connect('file:{self.board_scope.database_path}?mode=ro', uri=True)\n"
            "    roots = set()\n"
            "    for rid, metadata in c.execute('select task_id, metadata from task_runs where metadata is not null'):\n"
            "        try:\n"
            "            if json.loads(metadata).get('kind') == 'kanban_swarm_v1': roots.add(rid)\n"
            "        except (ValueError, AttributeError): pass\n"
            "    cur = c.execute('select * from tasks')\n"
            "    cols = [d[0] for d in cur.description]\n"
            "    for row in cur.fetchall():\n"
            "        rec = dict(zip(cols, row))\n"
            "        tid = rec.get('id')\n"
            "        if not isinstance(tid, str): continue\n"
            "        body = rec.get('body')\n"
            "        out[tid] = {k: rec.get(k) for k in want if k != 'body'}\n"
            "        out[tid]['body'] = body[:20000] if isinstance(body, str) else None\n"
            "        out[tid]['swarm_planning'] = tid in roots\n"
            "        if rec.get('status') in ('blocked', 'triage'):\n"
            "            event = c.execute(\"SELECT kind,payload FROM task_events WHERE task_id=? AND kind IN ('blocked','block_loop_detected','unblocked') ORDER BY id DESC LIMIT 1\", (tid,)).fetchone()\n"
            "            if event and event[0] != 'unblocked':\n"
            "                try:\n"
            "                    detail = json.loads(event[1] or '{}')\n"
            "                    if isinstance(detail, dict):\n"
            "                        out[tid]['block_reason'] = str(detail.get('reason') or '')[:2000]\n"
            "                        out[tid]['block_kind'] = detail.get('kind') or rec.get('block_kind')\n"
            "                except ValueError: pass\n"
            "except sqlite3.Error:\n"
            "    out = None\n"
            "print(json.dumps(out))\n"
        )
        try:
            with KANBAN_CLI_LOCK:
                completed = subprocess.run(
                    [
                        self.python_bin, "exec",
                        "--user", "10000:10000",
                        "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                        target.container_ref,
                        *self.board_scope.guarded_command(["python3", "-c", script]),
                    ],
                    check=False,
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
        except (OSError, subprocess.SubprocessError):
            return None
        if completed.returncode != 0:
            return None
        return self.parse_task_extras(completed.stdout)

    @classmethod
    def parse_task_extras(cls, raw: str) -> dict[str, dict[str, Any]] | None:
        try:
            payload = json.loads((raw or "").strip().splitlines()[-1])
        except (IndexError, ValueError):
            return None
        if not isinstance(payload, dict):
            return None
        out: dict[str, dict[str, Any]] = {}
        for task_id, rec in payload.items():
            if not isinstance(task_id, str) or not cls._TASK_ID_RE.fullmatch(task_id) or not isinstance(rec, dict):
                continue
            failures = rec.get("consecutive_failures")
            error = rec.get("last_failure_error")
            block_kind = rec.get("block_kind")
            body = rec.get("body")
            reason = rec.get("block_reason")
            out[task_id] = {
                "swarm_planning": rec.get("swarm_planning") is True,
                "body": body[:20000] if isinstance(body, str) and body.strip() else None,
                "consecutive_failures": failures if isinstance(failures, int) and not isinstance(failures, bool) and failures >= 0 else 0,
                "last_failure_error": error[:2000] if isinstance(error, str) and error.strip() else None,
                "last_heartbeat_at": cls._epoch_to_iso(rec.get("last_heartbeat_at")),
                "block_kind": block_kind if block_kind in KANBAN_BLOCK_KINDS else None,
                "block_reason": reason[:2000] if isinstance(reason, str) and reason.strip() else None,
            }
        return out

    @staticmethod
    def _epoch_to_iso(value: Any) -> str | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        if value <= 0:
            return None
        try:
            return iso(datetime.fromtimestamp(float(value), UTC))
        except (OverflowError, OSError, ValueError):
            return None

    @classmethod
    def _normalize(cls, row: Any) -> dict[str, Any] | None:
        if not isinstance(row, dict):
            return None
        task_id = row.get("id")
        title = row.get("title")
        status = row.get("status")
        if not isinstance(task_id, str) or not task_id.strip():
            return None
        if not isinstance(title, str) or not title.strip():
            return None
        if not isinstance(status, str) or not status.strip():
            return None
        assignee = row.get("assignee")
        result = row.get("result")
        priority = row.get("priority")
        session_id = row.get("session_id")
        return {
            "assignee": assignee if isinstance(assignee, str) and assignee.strip() else None,
            "completed_at": cls._epoch_to_iso(row.get("completed_at")),
            "priority": priority if isinstance(priority, int) and not isinstance(priority, bool) else 0,
            "result": result[:8000] if isinstance(result, str) and result.strip() else None,
            "session_id": session_id.strip()[:128]
            if isinstance(session_id, str) and session_id.strip()
            else None,
            "started_at": cls._epoch_to_iso(row.get("started_at")),
            "task_created_at": cls._epoch_to_iso(row.get("created_at")),
            "task_id": task_id.strip()[:128],
            "title": title.strip()[:500],
            "status": status if status in KANBAN_STATUSES else "unknown",
            "native_status": status,
        }

    def read_board(self, target: "RuntimeTarget") -> list[dict[str, Any]] | None:
        if not target.container_ref:
            return None
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.python_bin, "exec", "-i",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref,
                    *self.board_scope.guarded_command(["timeout", "40",
                    "hermes", "kanban", *self.board_scope.cli_args, "list", "--json",
                    # Keep archived rows in the mirror: without this the RPC
                    # deletes them (absent from the snapshot), so the archived
                    # view, its count, and run history all vanish the moment a
                    # card is archived. Newest-first keeps the newest work
                    # inside the cap.
                    "--archived", "--sort", "created-desc"]),
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=45,
            )
        if completed.returncode != 0:
            return None
        try:
            payload = json.loads(completed.stdout or "[]")
        except json.JSONDecodeError:
            return None
        if not isinstance(payload, list):
            return None
        tasks = [entry for entry in (self._normalize(row) for row in payload) if entry]
        # The RPC rejects anything larger; truncating here keeps the newest work
        # visible rather than failing the whole sync.
        return tasks[:KANBAN_MAX_TASKS]

    @staticmethod
    def stuck_decision(hb: Any, now: int, stale_seconds: int) -> tuple[bool, int | None]:
        """(is_stuck, heartbeat_age_seconds). A missing/unparseable heartbeat
        counts as stuck — a worker that never heartbeated is indistinguishable
        from one that stopped."""
        if hb is None:
            return True, None
        try:
            age = now - int(hb)
        except (TypeError, ValueError):
            return True, None
        return age >= stale_seconds, age

    @staticmethod
    def stuck_action(count: int, max_consecutive: int) -> str:
        """'reclaim' for the first stuck runs, 'block' once the card has
        wedged repeatedly and a fresh run is unlikely to help."""
        return "block" if count >= max_consecutive else "reclaim"

    def recover_capabilities(self, bridge, targets) -> None:
        """Recheck system-owned blockers without turning them into user questions."""
        from task_capability_recovery import CapabilityRecovery, RecoveryDeferred, recovery_task
        now = self._clock()
        if now - getattr(self, "_last_capability_recovery", float("-inf")) < 300:
            return
        self._last_capability_recovery = now
        if not hasattr(self, "_capability_recovery"):
            self._capability_recovery = CapabilityRecovery(pathlib.Path(
                os.environ.get("HERMES_TASK_RECOVERY_DIR", "/home/hermes/.local/state/hermes-hub/task-recovery")))
        if not hasattr(self, "_recovery_checked"):
            self._recovery_checked = {}
        candidates = []
        for target in targets:
            if not target.container_ref or target.workspace_mode != "personal":
                continue
            for row in self.boards.get(target.runtime_id, []):
                tid = row.get("task_id")
                extra = self.extras.get(target.runtime_id, {}).get(tid, {})
                if row.get("status") in {"blocked", "triage"} and extra.get("block_kind") == "capability":
                    candidates.append((target, tid))
        candidates.sort(key=lambda item: self._recovery_checked.get((item[0].runtime_id, item[1]), float("-inf")))
        live_keys = {(target.runtime_id, tid) for target, tid in candidates}
        self._recovery_checked = {key:value for key,value in self._recovery_checked.items() if key in live_keys}
        for target, tid in candidates[:2]:
            self._recovery_checked[(target.runtime_id, tid)] = now
            try:
                runner = TaskOpRunner(board=self.board_scope.name)
                task = recovery_task(runner.recovery_detail(target, tid))
                if not task or task["block_kind"] != "capability": continue
                profile = ProfileScope(task["assignee"]).name
                if profile not in RoutinesSync(bridge).registered_profiles(target): continue
                def probe():
                    return runner.capability_probe(target, profile, task["skills"])
                def resume():
                    # Roster may change during the probe; the native adapter also
                    # checks task state under its write transaction before moving it.
                    if profile not in RoutinesSync(bridge).registered_profiles(target):
                        raise RuntimeError("Profile is no longer authorized")
                    if not capability_recovery_environment_ready():
                        raise RecoveryDeferred("Runtime deployment in progress")
                    runner.resume_capability_task(target, task)
                decision = self._capability_recovery.consider(
                    target.runtime_id + "/" + self.board_scope.name, task, probe, resume)
                if decision == "resumed":
                    print(f"task_capability_recovery runtime={target.runtime_id} task={tid} status=resumed", flush=True)
            except Exception as error:
                print(f"task_capability_recovery runtime={target.runtime_id} task={tid} error={type(error).__name__}", flush=True)

    def watchdog_due(self) -> bool:
        now = self._clock()
        if self._last_watchdog is not None and (
            now - self._last_watchdog < self.WATCHDOG_INTERVAL_SECONDS
        ):
            return False
        self._last_watchdog = now
        return True

    def _running_task_heartbeats(self, target: "RuntimeTarget") -> list[dict[str, Any]]:
        """Read heartbeat/pid for running tasks straight from the container DB.
        The board CLI deliberately does not expose these fields, and reading
        SQLite directly is a single fast query instead of N `kanban show` calls."""
        if not target.container_ref:
            return []
        script = (
            "import sqlite3, json\n"
            f"c = sqlite3.connect('file:{self.board_scope.database_path}?mode=ro', uri=True)\n"
            "rows = c.execute(\"select id, worker_pid, last_heartbeat_at "
            "from tasks where status='running'\").fetchall()\n"
            "print(json.dumps([{'id': r[0], 'pid': r[1], 'hb': r[2]} for r in rows]))\n"
        )
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref,
                    *self.board_scope.guarded_command(["python3", "-c", script]),
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=20,
            )
        if completed.returncode != 0:
            return []
        try:
            payload = json.loads(completed.stdout or "[]")
        except json.JSONDecodeError:
            return []
        return [
            entry for entry in payload
            if isinstance(entry, dict) and isinstance(entry.get("id"), str)
        ]

    _TASK_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")

    def read_links(self, target: "RuntimeTarget") -> list[tuple[str, str]] | None:
        """The board's dependency edges, straight from the container DB.

        Verified against hermes-agent@1be70d6: `task_links(parent_id, child_id)`
        with a composite primary key (multi-parent DAGs are legal), and neither
        `kanban list --json` nor `_task_to_dict` serialises it — only per-task
        `show` carries parents/children. One direct query (the
        _running_task_heartbeats pattern) reads the whole edge set without a
        per-task CLI boot. Returns None when the read failed, so a transient
        exec error keeps the last good edges instead of blanking them.
        """
        if not target.container_ref:
            return None
        script = (
            "import sqlite3, json\n"
            "try:\n"
            f"    c = sqlite3.connect('file:{self.board_scope.database_path}?mode=ro', uri=True)\n"
            "    rows = c.execute('select parent_id, child_id from task_links').fetchall()\n"
            "except sqlite3.Error:\n"
            "    rows = []\n"
            "print(json.dumps([[r[0], r[1]] for r in rows]))\n"
        )
        try:
            with KANBAN_CLI_LOCK:
                completed = subprocess.run(
                    [
                        self.python_bin, "exec",
                        "--user", "10000:10000",
                        "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                        target.container_ref,
                        *self.board_scope.guarded_command(["python3", "-c", script]),
                    ],
                    check=False,
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
        except (OSError, subprocess.SubprocessError):
            # Edges are auxiliary: a failed read must never fail the board sync.
            return None
        if completed.returncode != 0:
            return None
        return self.parse_links(completed.stdout)

    @classmethod
    def parse_links(cls, stdout: str) -> list[tuple[str, str]]:
        try:
            payload = json.loads(stdout or "[]")
        except json.JSONDecodeError:
            return []
        if not isinstance(payload, list):
            return []
        edges: list[tuple[str, str]] = []
        seen: set[tuple[str, str]] = set()
        for row in payload:
            if not isinstance(row, list) or len(row) != 2:
                continue
            parent, child = row
            if not isinstance(parent, str) or not isinstance(child, str):
                continue
            if not cls._TASK_ID_RE.fullmatch(parent) or not cls._TASK_ID_RE.fullmatch(child):
                continue
            if parent == child or (parent, child) in seen:
                continue
            seen.add((parent, child))
            edges.append((parent, child))
        # Same ceiling as the board snapshot: a runaway edge set is an upstream
        # bug, not something to ship to the browser.
        return edges[:2000]

    def _exec_kanban(
        self,
        target: "RuntimeTarget",
        args: list[str],
        timeout: int = 25,
    ) -> subprocess.CompletedProcess[str]:
        with KANBAN_CLI_LOCK:
            return subprocess.run(
                [
                    self.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref,
                    "timeout", str(timeout),
                    "hermes", "kanban", *self.board_scope.cli_args, *args,
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=timeout + 15,
            )

    def watchdog(self, targets: Any) -> None:
        """Self-heal wedged running tasks.

        A running task whose worker stopped heartbeating gets its worker
        killed and the claim released, so the dispatcher spawns a fresh run —
        a new session usually routes around whatever path wedged the old one.
        After STUCK_MAX_CONSECUTIVE consecutive stuck runs the card is blocked
        with the watchdog reason instead, so a genuinely broken task stops
        burning tokens/CPU instead of cycling forever.
        """
        now = int(time.time())
        for target in targets:
            runtime_id = str(getattr(target, "runtime_id", "") or "")
            try:
                rows = self._running_task_heartbeats(target)
                if not rows:
                    continue
                running_ids: set[str] = set()
                for row in rows:
                    task_id = str(row["id"])
                    running_ids.add(task_id)
                    stuck, age = self.stuck_decision(
                        row.get("hb"), now, self.STUCK_MAX_STALE_SECONDS)
                    if not stuck:
                        continue
                    pid = row.get("pid")
                    if pid:
                        # Kill the wedged worker first so reclaim cannot spawn
                        # a duplicate beside a live process.
                        with KANBAN_CLI_LOCK:
                            subprocess.run(
                                [
                                    self.python_bin, "exec",
                                    "--user", "10000:10000",
                                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                                    target.container_ref,
                                    "kill", "-9", str(pid),
                                ],
                                check=False,
                                capture_output=True,
                                text=True,
                                timeout=15,
                            )
                    self._exec_kanban(target, ["reclaim", task_id])
                    count = self._stuck_counts.get(task_id, 0) + 1
                    self._stuck_counts[task_id] = count
                    if self.stuck_action(count, self.STUCK_MAX_CONSECUTIVE) == "block":
                        self._stuck_counts.pop(task_id, None)
                        self._exec_kanban(
                            target,
                            [
                                "block", task_id,
                                f"Auto-blocked after {count} stuck runs "
                                "(no heartbeat) — watchdog",
                            ],
                        )
                        print(
                            f"stuck_task_auto_blocked runtime={runtime_id[:8]} "
                            f"task={task_id[:24]} pid={pid} hb_age={age} run={count}",
                            flush=True,
                        )
                    else:
                        print(
                            f"stuck_task_auto_reclaimed runtime={runtime_id[:8]} "
                            f"task={task_id[:24]} pid={pid} hb_age={age} run={count}",
                            flush=True,
                        )
                # Forget cards that are no longer running so the consecutive
                # counter starts fresh for a task that later succeeds.
                stale = [key for key in self._stuck_counts if key not in running_ids]
                for key in stale:
                    self._stuck_counts.pop(key, None)
            except BaseException as error:  # noqa: BLE001 - watchdog never fails the cadence
                print(
                    f"kanban_watchdog_failed runtime={runtime_id[:8]} "
                    f"type={type(error).__name__}",
                    flush=True,
                )

    def _probe_write(self, target: "RuntimeTarget") -> bool:
        """Can the runtime user create/delete a file in the kanban dir?"""
        if not target.container_ref:
            return True
        completed = subprocess.run(
            [
                self.python_bin, "exec", "-i",
                "--user", "10000:10000",
                "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                target.container_ref,
                "sh", "-c",
                f"f={self.board_scope.directory}/.write-probe-$$; "
                '(umask 077; : > "$f") && rm -f "$f"',
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        return completed.returncode == 0

    def _report_write_health(self, bridge: "SupabaseBridge", target: "RuntimeTarget") -> None:
        """Record kanban write health on the runtime row (state changes only)."""
        runtime_id = target.runtime_id
        ok = self._probe_write(target)
        state = "ok" if ok else "permission_repair_required"
        if self._write_health.get(runtime_id) == state:
            return
        try:
            bridge.rest(
                "runtime_instances",
                method="PATCH",
                query=[("id", f"eq.{runtime_id}")],
                payload={
                    "kanban_health": state,
                    "kanban_health_checked_at": iso(),
                },
                prefer="return=minimal",
            )
            self._write_health[runtime_id] = state
        except Exception as error:  # noqa: BLE001 - health reporting must not break sync
            status = getattr(error, "status", None)
            print(
                f"kanban_write_health_report_failed runtime={runtime_id[:8]} "
                f"type={type(error).__name__}"
                f"{f' status={status}' if status is not None else ''}",
                flush=True,
            )
        if not ok:
            print(
                f"kanban_write_probe_failed runtime={runtime_id[:8]} "
                "reason=permission_repair_required (hermes-runtime-reconciler "
                "will repair allowlisted paths)",
                flush=True,
            )

    _TASK_ID_SAFE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")

    def _list_attachments(self, target: "RuntimeTarget", task_id: str) -> list[dict[str, Any]]:
        """List files under the kanban card's attachments dir (name/size/mtime)."""
        if not target.container_ref or not self._TASK_ID_SAFE.match(task_id):
            return []
        code = PIN_DIRECTORY_SCRIPT + (
            "import json,os\n"
            f"p=os.path.join('{self.board_scope.directory}/attachments', os.environ['KANBAN_TASK_ID'])\n"
            "out=[]\n"
            "try:\n"
            "  directory_fd=pin_directory(p)\n"
            "  for n in sorted(os.listdir(directory_fd)):\n"
            "    s=os.stat(n, dir_fd=directory_fd, follow_symlinks=False)\n"
            "    if stat.S_ISREG(s.st_mode):\n"
            "      out.append({'name': n[:128], 'size': s.st_size, 'modified_at': s.st_mtime})\n"
            "except FileNotFoundError:\n"
            "  pass\n"
            "print(json.dumps(out))\n"
        )
        completed = subprocess.run(
            [
                self.python_bin, "exec", "-i",
                "--user", "10000:10000",
                "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                "--env", f"KANBAN_TASK_ID={task_id}",
                target.container_ref, *self.board_scope.guarded_command(["python3", "-c", code]),
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if completed.returncode != 0:
            return []
        try:
            payload = json.loads((completed.stdout or "").strip().splitlines()[-1])
        except (IndexError, ValueError):
            return []
        if not isinstance(payload, list):
            return []
        return [
            {
                "name": str(entry.get("name"))[:128],
                "size": int(entry.get("size") or 0),
                "modified_at": entry.get("modified_at"),
            }
            for entry in payload
            if isinstance(entry, dict) and entry.get("name")
        ][:100]

    def _list_attachments_bulk(
        self, target: "RuntimeTarget", task_ids: list[str]
    ) -> dict[str, list[dict[str, Any]]]:
        """One `docker exec` listing the attachment dirs of many cards at once.

        The per-card `_list_attachments` costs a container exec each; at
        guardian cadence that was N execs per pass for an N-card board. The
        id list rides in on stdin as JSON so it is never an argv element.
        """
        safe_ids = [task_id for task_id in task_ids if self._TASK_ID_SAFE.match(task_id)]
        if not target.container_ref or not safe_ids:
            return {}
        code = PIN_DIRECTORY_SCRIPT + (
            "import json,os,sys\n"
            f"root='{self.board_scope.directory}/attachments'\n"
            "ids=json.load(sys.stdin)\n"
            "out={}\n"
            "for tid in ids:\n"
            "  p=os.path.join(root, tid)\n"
            "  files=[]\n"
            "  fd_mark=len(_pinned_fds)\n"
            "  try:\n"
            "    directory_fd=pin_directory(p)\n"
            "    for n in sorted(os.listdir(directory_fd)):\n"
            "      s=os.stat(n, dir_fd=directory_fd, follow_symlinks=False)\n"
            "      if stat.S_ISREG(s.st_mode):\n"
            "        files.append({'name': n[:128], 'size': s.st_size, 'modified_at': s.st_mtime})\n"
            "  except (FileNotFoundError, NotADirectoryError, PermissionError):\n"
            "    pass\n"
            "  finally:\n"
            "    while len(_pinned_fds)>fd_mark: os.close(_pinned_fds.pop())\n"
            "  if files:\n"
            "    out[tid]=files[:100]\n"
            "print(json.dumps(out))\n"
        )
        try:
            completed = subprocess.run(
                [
                    self.python_bin, "exec", "-i",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref, *self.board_scope.guarded_command(["python3", "-c", code]),
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=60,
                input=json.dumps(safe_ids),
            )
        except (OSError, subprocess.SubprocessError):
            return {}
        if completed.returncode != 0:
            return {}
        try:
            payload = json.loads((completed.stdout or "").strip().splitlines()[-1])
        except (IndexError, ValueError):
            return {}
        if not isinstance(payload, dict):
            return {}
        result: dict[str, list[dict[str, Any]]] = {}
        for task_id, entries in payload.items():
            if not isinstance(entries, list) or task_id not in safe_ids:
                continue
            result[task_id] = [
                {
                    "name": str(entry.get("name"))[:128],
                    "size": int(entry.get("size") or 0),
                    "modified_at": entry.get("modified_at"),
                }
                for entry in entries
                if isinstance(entry, dict) and entry.get("name")
            ][:100]
        return result

    def _attach_attachments(
        self, target: "RuntimeTarget", tasks: list[dict[str, Any]]
    ) -> None:
        """Enrich a board snapshot with each card's attachment list (in place).

        Runs at snapshot time (guardian cadence), never per Hub poll, so the
        bridge serves attachments from memory like the rest of the board. One
        container exec covers the whole board (was one per card).
        """
        listing = self._list_attachments_bulk(target, [task["task_id"] for task in tasks])
        for task in tasks:
            task["attachments"] = listing.get(task["task_id"], [])

    def _report_attachments(
        self, bridge: "SupabaseBridge", target: "RuntimeTarget", task_id: str
    ) -> None:
        """Mirror a card's attachment list; state-change only."""
        runtime_id = target.runtime_id
        attachments = self._list_attachments(target, task_id)
        key = (runtime_id, task_id)
        if self._last_attachments.get(key) == attachments:
            return
        try:
            bridge.rest(
                "rpc/sync_runtime_task_attachments",
                method="POST",
                payload={
                    "target_runtime_id": runtime_id,
                    "target_task_id": task_id,
                    "target_attachments": attachments,
                },
                prefer="return=minimal",
            )
            self._last_attachments[key] = attachments
        except Exception as error:  # noqa: BLE001 - one card must not break the sync
            status = getattr(error, "status", None)
            print(
                f"task_attachments_sync_failed runtime={runtime_id[:8]} task={task_id} "
                f"type={type(error).__name__}"
                f"{f' status={status}' if status is not None else ''}",
                flush=True,
            )

    # Run history is fetched with one `kanban show` per task, so bound how many
    # tasks get the treatment each pass; the newest work matters most.
    RUNS_TASKS_LIMIT = 12
    # The event stream is append-only; a long-lived recurring card could carry
    # hundreds of rows. Keep the newest, most relevant window.
    EVENTS_MAX = 300
    EVENTS_PAYLOAD_CHARS = 4000
    # Worker log tail for running cards: bytes pulled from the container, then
    # characters stored in the mirror (personal workspaces get none).
    LOG_TAIL_BYTES = 6000
    LOG_TAIL_MAX_CHARS = 12000

    @staticmethod
    def _normalize_run(raw: Any) -> dict[str, Any] | None:
        if not isinstance(raw, dict):
            return None
        ref = raw.get("id")
        if isinstance(ref, bool) or not isinstance(ref, int) or ref < 0:
            return None
        def _text(key: str, cap: int) -> str | None:
            value = raw.get(key)
            return value[:cap] if isinstance(value, str) and value.strip() else None
        def _epoch(key: str) -> str | None:
            value = raw.get(key)
            return str(value) if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None
        return {
            "run_ref": ref,
            "profile": _text("profile", 128),
            "status": _text("status", 40) or "unknown",
            "outcome": _text("outcome", 40),
            "error": _text("error", 2000),
            "summary": _text("summary", 8000),
            "metadata": raw.get("metadata") if isinstance(raw.get("metadata"), dict) else None,
            "started_at": _epoch("started_at"),
            "finished_at": _epoch("ended_at"),
        }

    @staticmethod
    def _normalize_comment(raw: Any) -> dict[str, Any] | None:
        if not isinstance(raw, dict):
            return None
        body = raw.get("body")
        if not isinstance(body, str) or not body.strip():
            return None
        author = raw.get("author")
        return {
            "author": author.strip()[:128] if isinstance(author, str) and author.strip() else None,
            "body": body.strip()[:8000],
            "created_at": KanbanSync._epoch_to_iso(raw.get("created_at")),
        }

    @staticmethod
    def _normalize_event(raw: Any) -> dict[str, Any] | None:
        if not isinstance(raw, dict):
            return None
        kind = raw.get("kind")
        if not isinstance(kind, str) or not kind.strip():
            return None
        event: dict[str, Any] = {
            "kind": kind.strip()[:64],
            "created_at": KanbanSync._epoch_to_iso(raw.get("created_at")),
            "run_id": raw.get("run_id")
            if isinstance(raw.get("run_id"), int) and not isinstance(raw.get("run_id"), bool)
            else None,
        }
        payload = raw.get("payload")
        if isinstance(payload, dict):
            try:
                encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=True)
            except (TypeError, ValueError):
                encoded = ""
            if len(encoded) <= KanbanSync.EVENTS_PAYLOAD_CHARS:
                event["payload"] = payload
            else:
                # Bounded replacement: keep the shape but drop oversized detail.
                event["payload"] = {"summary": encoded[:KanbanSync.EVENTS_PAYLOAD_CHARS]}
        return event

    @staticmethod
    def _block_from_events(payload: Any) -> tuple[str | None, str | None]:
        """The newest block's (kind, reason) from a task's event stream.

        `kanban list --json` never carries `block_kind`, so "Blocked" was all
        the Hub could ever say. The event stream does carry it — a block emits
        `{"kind": "blocked", "payload": {"kind": …, "reason": …}}` — and an
        `unblocked` event after it means the block no longer stands.
        """
        if not isinstance(payload, dict):
            return (None, None)
        events = payload.get("events")
        if not isinstance(events, list):
            return (None, None)
        for event in reversed(events):
            if not isinstance(event, dict):
                continue
            kind = event.get("kind")
            if kind == "unblocked":
                return (None, None)
            if kind not in {"blocked", "block_loop_detected"}:
                continue
            detail = event.get("payload")
            if not isinstance(detail, dict):
                return (None, None)
            block_kind = detail.get("kind")
            reason = detail.get("reason")
            return (
                block_kind[:40] if isinstance(block_kind, str) and block_kind else None,
                reason[:2000] if isinstance(reason, str) and reason.strip() else None,
            )
        return (None, None)

    def read_task_detail(self, target: "RuntimeTarget", task_id: str) -> dict[str, Any] | None:
        """Runs, comments, events, block state, and (running) log tail — all
        from one `kanban show` call plus an optional log peek."""
        payload = self._show(target, task_id)
        if payload is None:
            return None
        runs = payload.get("runs") if isinstance(payload, dict) else None
        if not isinstance(runs, list):
            return None
        normalized = [entry for entry in (self._normalize_run(row) for row in runs) if entry]
        block_kind, block_reason = self._block_from_events(payload)
        comments = [
            entry for entry in (self._normalize_comment(row) for row in payload.get("comments") or [])
            if entry
        ]
        events = [
            entry for entry in (self._normalize_event(row) for row in payload.get("events") or [])
            if entry
        ]
        task_payload = payload.get("task")
        status = task_payload.get("status") if isinstance(task_payload, dict) else None
        log_tail = None
        if status == "running":
            # Only live workers have anything to show; archived/completed logs
            # are the event stream's job, not a wall of raw text.
            log_tail = self._log_tail(target, task_id)
        return {
            "runs": normalized[:100],
            "comments": comments[:200],
            "events": events[: self.EVENTS_MAX],
            "block_kind": block_kind,
            "block_reason": block_reason,
            "log_tail": log_tail,
            "native_status": status,
            # `show --json` is the one CLI surface that serialises the card's
            # dependency edges (list --json does not).
            "parents": self._task_id_list(payload.get("parents")),
            "children": self._task_id_list(payload.get("children")),
        }

    @classmethod
    def _task_id_list(cls, value: Any) -> list[str]:
        if not isinstance(value, list):
            return []
        return [
            entry for entry in value
            if isinstance(entry, str) and cls._TASK_ID_RE.fullmatch(entry)
        ][:200]

    def _log_tail(self, target: "RuntimeTarget", task_id: str) -> str | None:
        """Last chunk of a running worker's log for the drawer's live view."""
        if not target.container_ref or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", task_id):
            return None
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref,
                    *self.board_scope.guarded_command(["timeout", "25",
                    "hermes", "kanban", *self.board_scope.cli_args, "log", task_id, "--tail", str(self.LOG_TAIL_BYTES)]),
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
        if completed.returncode != 0:
            return None
        tail = (completed.stdout or "").strip()
        if not tail:
            return None
        return tail[-self.LOG_TAIL_MAX_CHARS :]

    def read_runs(self, target: "RuntimeTarget", task_id: str) -> list[dict[str, Any]] | None:
        detail = self.read_task_detail(target, task_id)
        return None if detail is None else detail["runs"]

    def _show(self, target: "RuntimeTarget", task_id: str) -> dict[str, Any] | None:
        if not target.container_ref or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", task_id):
            return None
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref,
                    *self.board_scope.guarded_command(["timeout", "40",
                    "hermes", "kanban", *self.board_scope.cli_args, "show", task_id, "--json"]),
                ],
                check=False, capture_output=True, text=True, timeout=45,
            )
        if completed.returncode != 0:
            return None
        try:
            payload = json.loads(completed.stdout or "{}")
        except json.JSONDecodeError:
            return None
        return payload if isinstance(payload, dict) else None

    def read_task_row(self, target: "RuntimeTarget", task_id: str) -> dict[str, Any] | None:
        """The card's own row from `kanban show --json` (same shape as a
        `list --json` row) — the mutation bridge reads a card back with this
        after a write instead of waiting on the guardian's next sync."""
        payload = self._show(target, task_id)
        row = payload.get("task") if isinstance(payload, dict) else None
        return row if isinstance(row, dict) else None

    RUN_SNAPSHOT_SCRIPT = PIN_DIRECTORY_SCRIPT + r"""
import json, sqlite3, sys
from urllib.parse import quote
request = json.load(sys.stdin)
path = request['path']
directory, name = path.rsplit('/', 1)
parent = pin_directory(directory)
fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('Invalid board database')
os.close(fd)
c = sqlite3.connect('file:' + quote(path) + '?mode=ro', uri=True, timeout=2)
c.row_factory = sqlite3.Row
c.execute('PRAGMA query_only=ON')
c.execute('BEGIN')
out = {}
for task_id in request['ids'][:12]:
    rows = []
    for where in ['', " AND outcome='completed' AND summary IS NOT NULL"]:
        row = c.execute("SELECT id, profile, status, outcome, substr(error,1,2000) AS error, "
                        "substr(summary,1,8000) AS summary, started_at, ended_at "
                        "FROM task_runs WHERE task_id=?" + where + " ORDER BY id DESC LIMIT 1", (task_id,)).fetchone()
        if row is not None and not any(r['id'] == row['id'] for r in rows): rows.append(dict(row))
    out[task_id] = rows
c.close()
print(json.dumps(out))
"""

    def read_run_snapshot(self, target: "RuntimeTarget", ids: list[str]) -> dict[str, list[dict[str, Any]]] | None:
        """One bounded, read-only stdlib process instead of twelve CLI boots."""
        if not ids or not target.container_ref:
            return {}
        try:
            # SQLite coordinates with writers; this read must not wait on the
            # global CLI/mutation lock or boot the agent's tool registry.
            result = subprocess.run(
                [self.python_bin, "exec", "-i", "--user", "10000:10000", target.container_ref,
                 "python3", "-c", self.RUN_SNAPSHOT_SCRIPT],
                input=json.dumps({"path": self.board_scope.database_path, "ids": ids}),
                check=False, capture_output=True, text=True, timeout=15,
            )
            if result.returncode != 0:
                raise ValueError("snapshot unavailable")
            payload = json.loads(result.stdout)
            if not isinstance(payload, dict) or any(not isinstance(payload.get(tid), list) for tid in ids):
                raise ValueError("invalid snapshot")
            return {tid: [run for raw in payload[tid] if (run := self._normalize_run(raw))] for tid in ids}
        except (OSError, subprocess.SubprocessError, ValueError):
            print(f"task_runs_snapshot_failed runtime={target.runtime_id}", flush=True)
            return None

    def _sync_runs(self, bridge: "SupabaseBridge", target: "RuntimeTarget", tasks: list[dict[str, Any]]) -> None:
        """Best-effort per task: history must never fail the board sync."""
        # Newest active cards get detail first; a small window of recent
        # archived cards rides along so an archived drawer is not empty.
        active = [task for task in tasks if task.get("status") != "archived"][: self.RUNS_TASKS_LIMIT - 4]
        archived = [task for task in tasks if task.get("status") == "archived"][:4]
        recent = active + archived
        snapshot = self.read_run_snapshot(target, [task["task_id"] for task in recent])
        if snapshot is None:
            return
        for task in recent:
            task_id = str(task.get("task_id") or "")
            try:
                runs = snapshot.get(task_id, [])
                if runs:
                    newest = max(runs, key=lambda run: run["run_ref"])
                    self.latest_runs.setdefault(target.runtime_id, {})[task_id] = {
                        "run_ref": newest["run_ref"],
                        "status": newest["status"],
                        "outcome": newest["outcome"],
                        "error": newest["error"],
                    }
                    completed = [
                        run for run in runs
                        if run.get("outcome") == "completed" and run.get("summary")
                    ]
                    if completed:
                        newest_done = max(completed, key=lambda run: run["run_ref"])
                        summary = newest_done["summary"][:8000]
                        bucket = self.latest_summaries.setdefault(target.runtime_id, {})
                        if bucket.get(task_id) != summary:
                            bucket[task_id] = summary
                            # The drawer's Result comes from here; a new summary
                            # is a board change even when the row is not.
                            self.bump(target.runtime_id)
                # No Supabase mirror anymore (2026-08-08): runs/comments/events/
                # log tails live only in the container and are served live by
                # the kanban bridge. The in-memory latest_runs above is what the
                # notification rails still need.
            except Exception as error:  # noqa: BLE001 - history never fails the board
                status = getattr(error, "status", None)
                print(
                    f"task_runs_sync_failed task={task_id[:24]} type={type(error).__name__}"
                    f"{f' status={status}' if status is not None else ''}",
                    flush=True,
                )


    def sync_all(self, bridge: "SupabaseBridge", targets: Any, light: bool = False) -> int:
        """Mirror every runtime's board. A `light` pass reads the board, its
        attachments, edges and extras but skips the per-task run sync (12
        `kanban show` boots), so it is cheap enough to run every few seconds
        while something is moving."""
        synced = 0
        now = self._clock()
        for target in targets:
            runtime_id = target.runtime_id
            retry_at = self._retry_after.get(runtime_id)
            if retry_at is not None and now < retry_at:
                # Suspended after repeated failures — wait out the backoff
                # quietly instead of failing (and logging) every poll.
                continue
            self._report_write_health(bridge, target)
            try:
                tasks = self.read_board(target)
                if tasks is None:
                    # No container / unreadable board is not an error worth
                    # counting: there is simply nothing to sync this pass.
                    continue
                self._attach_attachments(target, tasks)
                changed = self.boards.get(runtime_id) != tasks
                self.boards[runtime_id] = tasks
                self.snapshot_times[runtime_id] = iso(datetime.now(UTC))
                edges = self.read_links(target)
                if edges is not None and edges != self.links.get(runtime_id):
                    self.links[runtime_id] = edges
                    changed = True
                extras = self.read_task_extras(target)
                if extras is not None and extras != self.extras.get(runtime_id):
                    self.extras[runtime_id] = extras
                    changed = True
                # No Supabase mirror for boards/cards/attachments anymore
                # (2026-08-08): the Hub reads everything live through the
                # kanban bridge. The in-memory board snapshot + latest runs are
                # still what the Slack/notification rails run on.
                if changed:
                    self.bump(runtime_id)
                if not light:
                    self._sync_runs(bridge, target, tasks)
                synced += 1
                had_failures = self._failures.pop(runtime_id, 0) > 0
                was_suspended = self._retry_after.pop(runtime_id, None) is not None
                if had_failures or was_suspended:
                    print(f"kanban_sync_recovered runtime={runtime_id}", flush=True)
            except BaseException as error:
                # One unreachable runtime must not stop the others, and a board
                # that cannot be read is not a reason to stop serving chat. The
                # status distinguishes "sync is broken" from "this target is
                # stale" (a 403 for a runtime with no control-plane row).
                status = getattr(error, "status", None)
                failures = self._failures.get(runtime_id, 0) + 1
                self._failures[runtime_id] = failures
                if failures >= self.FAILURE_LIMIT:
                    self._retry_after[runtime_id] = now + self.BACKOFF_SECONDS
                    print(
                        f"kanban_sync_suspended runtime={runtime_id} failures={failures} "
                        f"type={type(error).__name__}"
                        f"{f' status={status}' if status is not None else ''} "
                        f"reason=repeated_failure will_retry_after={int(self.BACKOFF_SECONDS)}s",
                        flush=True,
                    )
                else:
                    print(
                        f"kanban_sync_failed runtime={runtime_id} "
                        f"type={type(error).__name__}"
                        f"{f' status={status}' if status is not None else ''}",
                        flush=True,
                    )
        return synced


class KanbanNotifier:
    """Answers the Slack thread a Kanban card came from when the card finishes.

    The other half of Saad-as-CEO: `kanban_create` stamps the originating
    api_server session id on every card, Slack turns run under the stable
    `slack_personal_<hash>` session, and this class closes the loop —
    done/blocked cards (plus one nudge for a long-running one) become a
    threaded DM reply, delivered with the same bot token and byline as live
    turns.

    Idempotency lives in the database, not here: claim_personal_task_notifications
    inserts against a UNIQUE (runtime, task, kind), so a worker restart, a
    re-read board, or two workers racing cannot double-post. A candidate with no
    Slack route is recorded as `skipped` by the definer and never returned.

    Result privacy: the card result rides from `hermes kanban list --json`
    output straight into chat.postMessage and is not persisted anywhere on the
    way (the mirror keeps stripping personal results).
    """

    RESULT_EXCERPT_CHARS = 2800

    def __init__(self, clock: Any = time.time) -> None:
        self._clock = clock

    # Statuses that release a card's `blocked` notification slot: the card is
    # demonstrably back in flight, so the next block should notify again.
    RESET_STATUSES = frozenset({"triage", "todo", "scheduled", "ready", "running"})

    def _resets(self, tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [
            {"task_id": task["task_id"]}
            for task in tasks
            if isinstance(task.get("session_id"), str)
            and task["session_id"].startswith(KANBAN_NOTIFY_SESSION_PREFIX)
            and task.get("status") in self.RESET_STATUSES
        ]

    def _candidates(self, tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
        now = self._clock()
        candidates = []
        for task in tasks:
            session_id = task.get("session_id")
            if not isinstance(session_id, str) or not session_id.startswith(KANBAN_NOTIFY_SESSION_PREFIX):
                continue
            status = task.get("status")
            kind = None
            if status in {"done", "blocked"}:
                kind = status
                anchor = parse_iso(task.get("completed_at")) or parse_iso(task.get("task_created_at"))
                if anchor is not None and now - anchor.timestamp() > KANBAN_NOTIFY_MAX_AGE_SECONDS:
                    continue
            elif status == "running":
                started = parse_iso(task.get("started_at"))
                if started is None or now - started.timestamp() < KANBAN_NOTIFY_STALLED_AFTER_SECONDS:
                    continue
                if now - started.timestamp() > KANBAN_NOTIFY_MAX_AGE_SECONDS:
                    continue
                kind = "stalled"
            if kind is None:
                continue
            candidates.append({
                "task_id": task["task_id"],
                "kind": kind,
                "session_id": session_id,
            })
        return candidates

    def _compose(self, kind: str, task: dict[str, Any]) -> str:
        title = str(task.get("title") or "").strip() or "(untitled task)"
        if kind == "done":
            text = f"✅ *{title}* — done."
            result = str(task.get("result") or "").strip()
            if result:
                excerpt = result[: self.RESULT_EXCERPT_CHARS]
                if len(result) > self.RESULT_EXCERPT_CHARS:
                    excerpt += "\n…"
                text += f"\n\n{excerpt}"
        elif kind == "blocked":
            text = (
                f"🛑 *{title}* — blocked. "
                "Reply here with what it needs, or unblock it from the Hub task board."
            )
        else:
            started = parse_iso(task.get("started_at"))
            hours = ""
            if started is not None:
                hours = f" for {max(1, int((self._clock() - started.timestamp()) // 3600))}h"
            text = f"⏳ *{title}* — still running{hours}. I'll post the result here when it lands."
        hub_base = os.environ.get("HERMES_HUB_BASE_URL", "").strip().rstrip("/")
        if hub_base:
            text += f"\n\n<{hub_base}/tasks|Open the task board>"
        return text[:39000]

    def notify_all(self, bridge: "SupabaseBridge", targets: Any, boards: dict[str, list[dict[str, Any]]]) -> int:
        token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
        if not token:
            return 0
        configured_team = os.environ.get("MY_SAAD_SLACK_TEAM_ID", "").strip()
        delivered = 0
        for target in targets:
            if target.workspace_mode != "personal":
                continue
            tasks = boards.get(target.runtime_id)
            if not tasks:
                continue
            by_id = {task["task_id"]: task for task in tasks}
            try:
                candidates = self._candidates(tasks)
                resets = self._resets(tasks)
                if not candidates and not resets:
                    continue
                claimed = bridge.claim_task_notifications(target.runtime_id, candidates, resets)
            except BaseException as error:
                # A notification pass must never take down the poll loop; the
                # claim is idempotent, so the next pass simply tries again.
                print(
                    f"kanban_notify_claim_failed runtime={target.runtime_id} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
                continue
            for row in claimed:
                notification_id = str(row.get("notification_id") or "")
                channel = str(row.get("slack_channel_id") or "")
                task = by_id.get(str(row.get("task_id") or ""))
                if not notification_id or not channel or task is None:
                    continue
                try:
                    if configured_team and str(row.get("slack_team_id") or "") != configured_team:
                        bridge.finish_task_notification(notification_id, error_code="slack_not_configured")
                        continue
                    payload: dict[str, Any] = {
                        "channel": channel,
                        "text": self._compose(str(row.get("kind") or "done"), task),
                    }
                    thread_ts = str(row.get("slack_thread_ts") or "")
                    if thread_ts:
                        payload["thread_ts"] = thread_ts
                    ok, error_code = post_slack_message(token, payload)
                    if ok:
                        delivered += 1
                        bridge.finish_task_notification(notification_id)
                    else:
                        bridge.finish_task_notification(
                            notification_id, error_code=error_code or "slack_delivery_failed"
                        )
                        ops_notify("kanban_notify_failed", f"runtime={target.runtime_id[:8]}")
                except BaseException as error:
                    print(
                        f"kanban_notify_failed runtime={target.runtime_id} "
                        f"task={row.get('task_id')} type={type(error).__name__}",
                        flush=True,
                    )
        return delivered


class TaskOpRunner:
    """Turns a claimed task op into a `hermes kanban …` call inside the container.

    The same docker exec envelope KanbanSync uses to read the board is used here
    to write it: uid 10000 (the runtime user), HERMES_HOME=/opt/data. Every op's
    user-supplied text is passed as an argv element after a `--` sentinel, so a
    title like "--triage" can never be reinterpreted as a flag.

    `create --json` echoes the new task; its id is recorded back on the op so the
    dashboard can link straight to it. `--idempotency-key <op id>` makes a
    retried create (lease expiry, worker restart) return the same task instead of
    a duplicate.
    """

    def __init__(self, *, board: str = "default") -> None:
        self.board_scope = BoardScope(board)
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")

    def _exec(self, target: "RuntimeTarget", args: list[str], timeout: int = 45):
        with KANBAN_CLI_LOCK:
            return subprocess.run(
                [
                    self.docker_bin, "exec", "-i",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref,
                    *self.board_scope.guarded_command(["hermes", "kanban", *self.board_scope.cli_args, *args]),
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=timeout,
            )

    def _exec_raw(self, target: "RuntimeTarget", args: list[str], timeout: int = 30):
        """A docker exec without the `hermes kanban` wrapper (kill, etc.)."""
        with KANBAN_CLI_LOCK:
            return subprocess.run(
                [
                    self.docker_bin, "exec", "-i",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.board_scope.database_path}",
                    target.container_ref, *args,
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=timeout,
            )

    def _worker_pid(self, target: "RuntimeTarget", task_id: str) -> int | None:
        """Read the live task's pid, which the CLI intentionally omits.

        Use the same verified SQLite columns as the guardian. Historical run
        pids can be reused by another process and must never be signalled.
        """
        script = (
            "import sqlite3, json, sys\n"
            f"c = sqlite3.connect('file:{self.board_scope.database_path}?mode=ro', uri=True)\n"
            "row = c.execute('select status, worker_pid from tasks where id = ?', (sys.argv[1],)).fetchone()\n"
            "print(json.dumps({'status': row[0], 'pid': row[1]} if row else None))\n"
        )
        completed = self._exec_raw(target, ["python3", "-c", script, task_id])
        if completed.returncode != 0:
            raise RuntimeError("Could not check the task worker. No task was deleted.")
        try:
            payload = json.loads(completed.stdout)
        except (json.JSONDecodeError, TypeError):
            raise RuntimeError("Could not check the task worker. No task was deleted.") from None
        if payload is None:
            return None
        if not isinstance(payload, dict) or "status" not in payload:
            raise RuntimeError("Could not check the task worker. No task was deleted.")
        if payload["status"] != "running":
            return None
        pid = payload.get("pid")
        if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1:
            raise RuntimeError("The running task has no valid worker id. Restart the runtime before deleting it.")
        return pid

    def _wait_worker_exit(self, target: "RuntimeTarget", pid: int) -> bool:
        # A successful TERM only acknowledges delivery. Verify that the
        # process is gone, bounded to ten probes, before touching its card.
        for attempt in range(10):
            probe = self._exec_raw(target, ["kill", "-0", str(pid)], timeout=2)
            if probe.returncode != 0:
                if "No such process" in (probe.stderr or ""):
                    return True
                raise RuntimeError("Could not verify that the task worker stopped. No task was deleted.")
            if attempt < 9:
                time.sleep(0.1)
        return False

    def _stop_worker(self, target: "RuntimeTarget", task_id: str) -> None:
        """Stop and verify a live worker before making its card archival.

        Keep its running claim until the process exits. Then block the card
        using the existing CLI operation, instead of reclaiming it to ready
        where the dispatcher could start a new worker before archive runs.
        """
        if not target.container_ref:
            return
        pid = self._worker_pid(target, task_id)
        if pid is None:
            return
        self._exec_raw(target, ["kill", "-TERM", str(pid)])
        if not self._wait_worker_exit(target, pid):
            self._exec_raw(target, ["kill", "-KILL", str(pid)])
            if not self._wait_worker_exit(target, pid):
                raise RuntimeError("The task worker could not be stopped. The task was not deleted.")
        parked = self._exec_raw(target, [
            "hermes", "kanban", "block", "--kind", "capability", "--", task_id,
            "Execution stopped by your request; finishing task removal.",
        ])
        if parked.returncode != 0:
            # A TERM handler may complete the task itself. Re-read the live
            # state before accepting that race; unknown/running remains a failure.
            if self._worker_pid(target, task_id) is not None:
                raise RuntimeError(self._stderr_tail(parked))

    @staticmethod
    def _stderr_tail(completed: Any) -> str:
        lines = [
            re.sub(r"[^\x20-\x7e]", "?", line.strip())[:240]
            for line in (completed.stderr or "").splitlines()
            if line.strip()
        ]
        return lines[-1] if lines else f"kanban exited {completed.returncode}"

    @staticmethod
    def _created_task_id(stdout: str) -> str | None:
        try:
            payload = json.loads(stdout or "")
        except json.JSONDecodeError:
            return None
        if isinstance(payload, dict):
            task_id = payload.get("id")
            if isinstance(task_id, str) and task_id.strip():
                return task_id.strip()[:128]
        return None

    def _review_implementer(self, target: "RuntimeTarget", task_id: str) -> str:
        # show --json omits event IDs. Read the same latest-by-id handoff
        # that native request_changes/reopen_review consume, without guessing.
        script = PIN_DIRECTORY_SCRIPT + """
import json, sqlite3, sys
parent_path, filename = sys.argv[1].rsplit('/', 1)
parent = pin_directory(parent_path)
handle = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
info = os.fstat(handle)
if not stat.S_ISREG(info.st_mode): raise ValueError('Invalid board database')
path = '/proc/self/fd/' + str(parent) + '/' + filename
conn = sqlite3.connect('file:' + path + '?mode=ro', uri=True)
current = os.stat(filename, dir_fd=parent, follow_symlinks=False)
if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino): raise ValueError('Board changed during authorization')
row = conn.execute("SELECT payload FROM task_events WHERE task_id = ? AND kind = 'review_requested' ORDER BY id DESC LIMIT 1", (sys.argv[2],)).fetchone()
payload = json.loads(row[0]) if row and row[0] else {}
print(json.dumps(payload.get('implementer')))
"""
        completed = self._exec_raw(target, ["python3", "-I", "-S", "-c", script, self.board_scope.database_path, task_id])
        try:
            if completed.returncode != 0: raise ValueError()
            return ProfileScope(json.loads(completed.stdout)).name
        except (ValueError, TypeError):
            raise RuntimeError("Review implementer provenance unavailable") from None

    @staticmethod
    def _swarm_attempt_script() -> str:
        # The receipt is only an execution-attempt marker. Native cards and
        # blackboard comments remain the sole topology/progress records.
        return PIN_DIRECTORY_SCRIPT + """
import ctypes, ctypes.util, json, re, sys
path, operation = sys.argv[1:3]
if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}', operation): raise ValueError('Invalid operation')
parent_path, filename = path.rsplit('/', 1)
parent = pin_directory(parent_path)
handle = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
if not stat.S_ISREG(os.fstat(handle).st_mode): raise ValueError('Invalid board database')
if sys.platform.startswith('linux'):
    location = os.readlink('/proc/self/fd/' + str(parent))
elif sys.platform == 'darwin':
    import fcntl
    location = fcntl.fcntl(parent, 50, bytes(1024)).split(bytes([0]), 1)[0].decode()
else: raise RuntimeError('Pinned directory resolution unavailable')
if location.endswith(' (deleted)'): raise RuntimeError('Board directory unavailable')
lib = ctypes.CDLL(ctypes.util.find_library('sqlite3'))
pointer = ctypes.c_void_p
lib.sqlite3_libversion_number.restype = ctypes.c_int
if lib.sqlite3_libversion_number() < 3031000: raise RuntimeError('SQLite nofollow unavailable')
lib.sqlite3_open_v2.argtypes = [ctypes.c_char_p, ctypes.POINTER(pointer), ctypes.c_int, ctypes.c_char_p]
lib.sqlite3_close.argtypes = [pointer]
callback_type = ctypes.CFUNCTYPE(ctypes.c_int, pointer, ctypes.c_int, ctypes.POINTER(ctypes.c_char_p), ctypes.POINTER(ctypes.c_char_p))
lib.sqlite3_exec.argtypes = [pointer, ctypes.c_char_p, callback_type, pointer, ctypes.POINTER(ctypes.c_char_p)]
connection = pointer()
if lib.sqlite3_open_v2(os.path.join(location, filename).encode(), ctypes.byref(connection), 0x00000001 | 0x01000000, None): raise RuntimeError('Board unavailable')
def query(sql):
    rows = []
    @callback_type
    def receive(_, count, values, names):
        if len(rows) >= 50: return 1
        rows.append([values[i].decode() if values[i] is not None else None for i in range(count)])
        return 0
    if lib.sqlite3_exec(connection, sql.encode(), receive, None, None): raise RuntimeError('Native topology unavailable')
    return rows
try:
    # Operation is syntax-validated above; no user content enters this SQL.
    roots = query("SELECT id FROM tasks WHERE idempotency_key = '" + operation + "' LIMIT 2")
    if len(roots) > 1: raise RuntimeError('Ambiguous native swarm roots')
    topology = None
    if roots:
        root = roots[0][0]
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', root or ''): raise RuntimeError('Invalid native root')
        comments = query("SELECT substr(body,1,32769) FROM task_comments WHERE task_id = '" + root + "' AND body LIKE '[swarm:blackboard] %' ORDER BY id DESC LIMIT 50")
        for (body,) in comments:
            if len(body) > 32768: raise RuntimeError('Native topology comment too large')
            try: update = json.loads(body[len('[swarm:blackboard] '):])
            except (ValueError, TypeError): continue
            if isinstance(update, dict) and update.get('key') == 'topology':
                topology = update.get('value'); break
        if not isinstance(topology, dict) or topology.get('root_id') != root: raise RuntimeError('Native swarm topology missing')
        workers = topology.get('worker_ids')
        if not isinstance(workers, list) or not 1 <= len(workers) <= 8: raise RuntimeError('Invalid native workers')
        ids = [root, *workers, topology.get('verifier_id'), topology.get('synthesizer_id')]
        if any(not isinstance(i, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', i) for i in ids) or len(set(ids)) != len(ids): raise RuntimeError('Invalid native topology')
    try:
        os.mkdir('.hub-swarm-attempts', 0o700, dir_fd=parent)
        os.fsync(parent)
    except FileExistsError: pass
    receipts = os.open('.hub-swarm-attempts', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        # Also retain evidence when recovering an old archived root, so its
        # subsequent purge cannot make a retry look like a first attempt.
        marker = os.open(operation, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=receipts)
        os.fsync(marker); os.close(marker); os.fsync(receipts)
    except FileExistsError:
        if topology is None:
            raise RuntimeError('Previous swarm attempt is unconfirmed; automatic retry refused')
    finally: os.close(receipts)
    print(json.dumps({'existing': topology}))
finally:
    lib.sqlite3_close(connection)
"""

    def _prepare_swarm_attempt(self, target: "RuntimeTarget", op: dict[str, Any]) -> dict[str, Any] | None:
        completed = self._exec_raw(target, ["python3", "-I", "-S", "-c", self._swarm_attempt_script(),
                                            self.board_scope.database_path, str(op["id"])])
        if completed.returncode != 0:
            raise RuntimeError("Swarm retry safety could not be confirmed. " + self._stderr_tail(completed))
        try:
            payload = json.loads(completed.stdout)
            if not isinstance(payload, dict) or "existing" not in payload: raise ValueError()
            existing = payload["existing"]
            if existing is not None and not isinstance(existing, dict): raise ValueError()
            return existing
        except (ValueError, TypeError):
            raise RuntimeError("Swarm retry safety returned an invalid result") from None

    def execution_profiles(self, target: "RuntimeTarget", op: dict[str, Any]) -> list[str]:
        """Read actual native execution subjects immediately before authorization."""
        if op.get("op") == "swarm":
            spec = op.get("swarm_spec")
            if not isinstance(spec, dict) or not isinstance(spec.get("workers"), list):
                raise RuntimeError("Invalid native swarm specification")
            profiles = {ProfileScope(spec.get(role)).name for role in ("verifier", "synthesizer")}
            profiles.update(ProfileScope(worker.get("profile")).name for worker in spec["workers"])
            # Reuse the full native adapter validation before authorization.
            from native_collaboration import swarm_arguments
            swarm_arguments({**spec, "idempotency_key": str(op["id"])}, profiles)
            return sorted(profiles)
        requested = op.get("assignee")
        profiles = set()
        if op.get("op") == "create":
            return [ProfileScope(requested or "default").name]
        task_id = str(op.get("target_task_id") or "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", task_id):
            raise RuntimeError("Invalid task authorization target")
        completed = self._exec(target, ["show", task_id, "--json"])
        if completed.returncode != 0:
            raise RuntimeError("Native task authorization state unavailable")
        try:
            detail = json.loads(completed.stdout)
        except (TypeError, ValueError):
            raise RuntimeError("Native task authorization state unavailable") from None
        task = detail.get("task") if isinstance(detail, dict) else None
        if not isinstance(task, dict) or task.get("id") != task_id:
            raise RuntimeError("Native task authorization state unavailable")
        profiles.add(ProfileScope(task.get("assignee") or "default").name)
        if requested:
            profiles.add(ProfileScope("default" if requested == "none" else requested).name)
        if op.get("op") in {"request-changes", "reopen-review"}:
            profiles.add(self._review_implementer(target, task_id))
        return sorted(profiles)

    def recovery_detail(self, target, task_id):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", task_id):
            raise ValueError("Invalid recovery task")
        script = """
import sqlite3, json, sys
c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro', uri=True)
c.row_factory=sqlite3.Row
c.execute('BEGIN')
row=c.execute('SELECT id,status,assignee,current_run_id,skills FROM tasks WHERE id=?',(sys.argv[2],)).fetchone()
event=c.execute("SELECT id,kind,payload,created_at FROM task_events WHERE task_id=? AND kind IN ('blocked','block_loop_detected','unblocked') ORDER BY id DESC LIMIT 1",(sys.argv[2],)).fetchone()
print(json.dumps({'task':dict(row) if row else None,'events':[dict(event)] if event else []}))
c.close()
"""
        result = subprocess.run([self.docker_bin, "exec", "--user", "10000:10000",
            "--env", "HERMES_HOME=/opt/data", target.container_ref,
            *self.board_scope.guarded_command(["python3", "-I", "-S", "-c", script,
                self.board_scope.database_path, task_id])],
            check=False, capture_output=True, text=True, timeout=5)
        if result.returncode != 0: raise RuntimeError("Recovery state unavailable")
        return json.loads(result.stdout)

    def capability_probe(self, target, profile, skills):
        from task_capability_recovery import CAPABILITY_PROBE_SCRIPT
        scope = ProfileScope(profile)
        # Schema discovery does not touch the board; never hold KANBAN_CLI_LOCK
        # while a provider probe can wait, or it would freeze UI board reads.
        result = subprocess.run([self.docker_bin, "exec", "--user", "10000:10000",
            "--env", f"HERMES_HOME={scope.home}", target.container_ref, "/opt/hermes/.venv/bin/python",
            "-c", CAPABILITY_PROBE_SCRIPT, scope.name, json.dumps(skills)],
            check=False, capture_output=True, text=True, timeout=45)
        if result.returncode != 0:
            raise RuntimeError("Capability recovery probe unavailable")
        report = json.loads(result.stdout)
        if not isinstance(report, dict): raise RuntimeError("Invalid capability probe")
        return report

    def resume_capability_task(self, target, task):
        from task_capability_recovery import RESUME_SCRIPT
        result = self._exec_raw(target, self.board_scope.guarded_command([
            "/opt/hermes/.venv/bin/python", "-c", RESUME_SCRIPT,
            self.board_scope.database_path, json.dumps(task)]), timeout=10)
        if result.returncode != 0:
            raise RuntimeError("Capability recovery transition unconfirmed; will not replay")

    def preflight_profiles(self, target: "RuntimeTarget", op: dict[str, Any], profiles: list[str]) -> None:
        """Reject known configuration failures before starting another attempt."""
        if op.get("op") not in {"create", "swarm", "unblock", "promote", "reassign", "request-review", "request-changes", "reopen-review"}:
            return
        executing = profiles
        if op.get("op") in {"reassign", "request-review"} and op.get("assignee"):
            executing = [ProfileScope("default" if op["assignee"] == "none" else op["assignee"]).name]
        elif op.get("op") in {"request-changes", "reopen-review"}:
            executing = [self._review_implementer(target, str(op["target_task_id"]))]
        if not set(executing).issubset(profiles):
            raise RuntimeError("Execution profile changed after authorization; retry the operation")
        for name in sorted(set(executing)):
            profile = ProfileScope(name)
            result = subprocess.run(
                [self.docker_bin, "exec", "-i", "--user", "10000:10000", "--env", f"HERMES_HOME={profile.home}",
                 target.container_ref, "/opt/hermes/.venv/bin/python", "-",
                 "--runtime-root", "/opt/data", "--profile", profile.name, "--verify-tools"],
                # Use the helper co-installed with this worker, so rolling out
                # ahead of runtime reconciliation cannot break all dispatches.
                input=pathlib.Path(__file__).with_name("ensure-agent-reach.py").read_text(),
                check=False, capture_output=True, text=True, timeout=30,
            )
            try:
                report = json.loads(result.stdout)
            except (ValueError, TypeError):
                raise RuntimeError(f"Agent {name} capability preflight unavailable; no task was dispatched") from None
            if result.returncode != 0 or not isinstance(report, dict) or report.get("ready") is not True or report.get("profile") != name:
                missing = report.get("missing_toolsets", []) + report.get("missing_tools", []) if isinstance(report, dict) else []
                detail = ", ".join(item for item in missing if isinstance(item, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", item))[:300]
                raise RuntimeError(f"Agent {name} cannot execute: {detail or 'capability check failed'}. Repair its configuration before retrying.")

    def command(self, op: dict[str, Any]) -> list[str]:
        """The `hermes kanban` argv (without the docker envelope) for this op."""
        kind = op.get("op")
        if kind == "swarm":
            from native_collaboration import swarm_arguments
            spec = op.get("swarm_spec")
            if not isinstance(spec, dict): raise ValueError("Invalid native swarm specification")
            profiles = {ProfileScope(spec.get(role)).name for role in ("verifier", "synthesizer")}
            profiles.update(ProfileScope(worker.get("profile")).name for worker in spec.get("workers", []))
            return swarm_arguments({**spec, "idempotency_key": str(op["id"])}, profiles)
        if kind == "create":
            args = ["create"]
            if op.get("body"):
                args += ["--body", str(op["body"])]
            if op.get("assignee"):
                args += ["--assignee", str(op["assignee"])]
            if op.get("workspace"):
                args += ["--workspace", str(op["workspace"])]
            if op.get("skills"):
                for skill in (part.strip() for part in str(op["skills"]).split(",") if part.strip()):
                    args += ["--skill", skill]
            if op.get("target_status") == "triage":
                # Park in triage: the runtime's specifier fleshes the card out
                # and promotes it, instead of dispatching a half-formed request.
                args += ["--triage"]
            priority = op.get("priority")
            if isinstance(priority, int) and not isinstance(priority, bool) and priority > 0:
                args += ["--priority", str(priority)]
            if op.get("parent_task_id"):
                args += ["--parent", str(op["parent_task_id"])]
            args += [
                "--created-by", "dashboard",
                "--idempotency-key", str(op["id"]), "--json", "--", str(op["title"]),
            ]
            return args
        if kind == "request-review":
            reviewer = ProfileScope(op.get("assignee")).name
            args = ["request-review", "--reviewer", reviewer]
            if op.get("note"): args += ["--summary", str(op["note"])]
            return [*args, "--", str(op["target_task_id"])]
        if kind == "request-changes":
            if not op.get("note"): raise ValueError("Describe required changes")
            return ["request-changes", "--", str(op["target_task_id"]), str(op["note"])]
        if kind == "reopen-review":
            args = ["reopen-review"]
            if op.get("note"): args += ["--reason", str(op["note"])]
            return [*args, "--", str(op["target_task_id"])]
        if kind == "comment":
            return ["comment", "--author", "dashboard", "--", str(op["target_task_id"]), str(op["note"])]
        if kind == "unblock":
            args = ["unblock"]
            if op.get("note"):
                args += ["--reason", str(op["note"])]
            args += ["--", str(op["target_task_id"])]
            return args
        if kind == "archive":
            return ["archive", "--", str(op["target_task_id"])]
        if kind == "specify":
            # Auto-refine on demand: the runtime's auxiliary LLM rewrites the
            # triage card's body into a full spec and promotes it to todo.
            return ["specify", "--author", "dashboard", "--json", "--", str(op["target_task_id"])]
        if kind == "reassign":
            return ["assign", "--", str(op["target_task_id"]), str(op["assignee"])]
        if kind == "complete":
            args = ["complete"]
            if op.get("note"):
                args += ["--result", str(op["note"])]
            args += ["--", str(op["target_task_id"])]
            return args
        if kind == "block":
            block_kind = str(op.get("target_status") or "needs_input")
            if block_kind not in {"capability", "dependency", "needs_input", "transient"}:
                block_kind = "needs_input"
            reason = str(op.get("note") or "Blocked from the Hub board.")
            return ["block", "--kind", block_kind, "--", str(op["target_task_id"]), reason]
        if kind == "promote":
            args = ["promote", "--", str(op["target_task_id"])]
            if op.get("note"):
                args.append(str(op["note"]))
            return args
        if kind == "schedule":
            args = ["schedule", "--", str(op["target_task_id"])]
            if op.get("note"):
                args.append(str(op["note"]))
            return args
        if kind == "reclaim":
            # Stop a running card: release the dispatcher's worker claim, the
            # process is reaped and the card returns to ready.
            return ["reclaim", "--", str(op["target_task_id"])]
        if kind == "delete":
            # Permanent delete — the CLI only purges already-archived cards.
            # Task ids are t_<slug>, so no option-parsing risk without `--`.
            return ["archive", "--rm", str(op["target_task_id"])]
        raise RuntimeError(f"Unknown task op: {kind!r}")

    def run(self, target: "RuntimeTarget", op: dict[str, Any]) -> tuple[str | None, str]:
        """Execute the op. Returns (created_task_id, human result). Raises on failure."""
        if not target.container_ref:
            raise RuntimeError("runtime has no container")
        kind = op.get("op")
        if kind == "swarm":
            self.command(op)  # Validate before creating an attempt marker.
            existing = self._prepare_swarm_attempt(target, op)
            if existing is not None:
                return existing["root_id"], json.dumps({key: existing[key] for key in ("root_id", "worker_ids", "verifier_id", "synthesizer_id")})
        task_id = str(op.get("target_task_id") or "")
        if kind in {"archive", "delete"} and task_id:
            # Never leave a worker behind its card: stop it before archiving
            # or deleting (2026-08-08 orphan-worker incident).
            self._stop_worker(target, task_id)
        if kind == "delete":
            # The CLI only purges archived cards. Make delete a complete
            # operation for any state after stopping its active worker.
            archived = self._exec(target, ["archive", "--", task_id])
            if archived.returncode != 0 and not any(
                message in (archived.stderr or "")
                for message in ("unknown id or terminal state", "not running or unknown id")
            ):
                raise RuntimeError(self._stderr_tail(archived))
        completed = self._exec(target, self.command(op))
        if completed.returncode != 0:
            # A card the mirror showed as blocked may already be unblocked by
            # the time this op runs (a Slack reply, another worker, the
            # dispatcher itself). The desired end state is already true —
            # that is not an error, and failing the op would just confuse the
            # person who clicked Unblock.
            if kind == "unblock" and "not blocked/scheduled" in (completed.stderr or ""):
                return None, "Card was already unblocked."
            # Same for archive: the card may already be archived (the direct
            # container path or another worker got there first).
            if kind == "archive" and (
                "unknown id or terminal state" in (completed.stderr or "")
                or "not running or unknown id" in (completed.stderr or "")
            ):
                return None, "Card was already archived."
            raise RuntimeError(self._stderr_tail(completed))
        if kind == "swarm":
            try:
                topology = json.loads(completed.stdout)
                root_id = topology["root_id"]
                if not isinstance(root_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", root_id): raise ValueError()
                if not isinstance(topology.get("worker_ids"), list) or not topology["worker_ids"]: raise ValueError()
                if any(not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", identifier) for identifier in [*topology["worker_ids"], topology.get("verifier_id"), topology.get("synthesizer_id")]): raise ValueError()
            except (TypeError, ValueError, KeyError):
                raise RuntimeError("Native swarm creation returned no valid topology; retry with the same request") from None
            return root_id, json.dumps({key: topology[key] for key in ("root_id", "worker_ids", "verifier_id", "synthesizer_id")})
        if kind == "create":
            created = self._created_task_id(completed.stdout)
            return created, (f"Created task {created}." if created else "Created task.")
        if kind == "comment":
            return None, "Comment posted."
        if kind == "unblock":
            return None, "Returned to the queue."
        if kind == "reassign":
            return None, "Reassigned."
        if kind == "complete":
            return None, "Marked done."
        if kind == "block":
            return None, "Blocked."
        if kind == "promote":
            return None, "Promoted."
        if kind == "schedule":
            return None, "Scheduled."
        if kind == "reclaim":
            return None, "Stopped."
        if kind == "delete":
            return None, "Deleted permanently."
        if kind in {"request-review", "request-changes", "reopen-review"}:
            return None, "Review updated."
        return None, "Archived."


def process_task_op(
    bridge: SupabaseBridge,
    runtime: HermesRuntime,
    runner: TaskOpRunner,
    op: dict[str, Any],
) -> None:
    op_id = str(op["id"])
    try:
        target = runtime.targets.get(str(op.get("runtime_id", "")))
        if target is None:
            raise RuntimeError("runtime target is not connected")
        scope = BoardScope(op.get("board", "default"))
        scoped_runner = runner if scope.name == "default" else TaskOpRunner(board=scope.name)
        profiles = scoped_runner.execution_profiles(target, op)
        allowed = bridge.rest("rpc/authorize_claimed_task_profiles", method="POST",
                              payload={"target_op_id": op_id, "target_profiles": profiles})
        if allowed is not True:
            raise RuntimeError("Task execution is no longer authorized")
        scoped_runner.preflight_profiles(target, op, profiles)
        created, result = scoped_runner.run(target, op)
        bridge.finish_task_op(op_id, created_task_id=created, result=result)
    except BaseException as error:
        try:
            bridge.finish_task_op(op_id, error=str(error))
        except BaseException:
            pass
        detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:320]
        print(
            f"task_op={op_id} op={op.get('op')} status=failed "
            f"type={type(error).__name__} detail={detail}",
            flush=True,
        )


_APPROVAL_LOCK_GUARD = threading.Lock()
_APPROVAL_LOCKS: dict[str, Any] = {}


def _approval_lock(runtime_id: str):
    # Shared by recovery and HTTP; never hold the registry lock during I/O.
    with _APPROVAL_LOCK_GUARD:
        return _APPROVAL_LOCKS.setdefault(runtime_id, threading.RLock())


class ApprovalSync:
    """Bridges in-container write proposals to the Hub's approvals table.

    When an agent attempts a protected Google write, the tool gateway drops a
    signed 0600 proposal in /opt/data/.hub/proposals and answers 409. This
    host-side sync — which already serves the runtime and holds the only Supabase
    credential — registers each proposal as a pending approval for the owner, then
    writes the owner's decision back into the container for the gateway to act on.
    The container never holds a Supabase credential; the trust boundary is kept by
    doing all Supabase work here, not in a new in-container sidecar.

    All file I/O is `docker exec --user 0:0` because the gateway owns the files as
    root. Every id is validated against the uuid shape before it touches a shell
    path, so a filename can never inject into the `cat`/`ls` commands.
    """

    def __init__(self) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self.slack_token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
        # No hardcoded fallback: an unset hub base omits the "Review in Hub"
        # button entirely (see _notify below) rather than silently mislinking
        # to a staging host.
        self.hub_url = hub_base()

    def _exec(self, target: "RuntimeTarget", args: list[str], stdin: str | None = None, timeout: int = 30):
        return subprocess.run(
            [
                self.docker_bin, "exec", "-i", "--user", "0:0",
                "--env", "HERMES_HOME=/opt/data",
                target.container_ref, *args,
            ],
            check=False, capture_output=True, text=True, input=stdin, timeout=timeout,
        )

    def _list(self, target: "RuntimeTarget") -> set[str]:
        completed = self._exec(target, ["sh", "-c", f"ls {APPROVAL_PROPOSALS_DIR} 2>/dev/null || true"])
        if completed.returncode != 0:
            return set()
        return {line.strip() for line in completed.stdout.splitlines() if line.strip()}

    def _read(self, target: "RuntimeTarget", name: str) -> dict[str, Any] | None:
        if not re.fullmatch(r"[0-9a-f-]{36}(?:\.(?:registered|decision|consumed))?\.json", name):
            return None
        script = """import os,stat,sys
fd=os.open(sys.argv[1],os.O_RDONLY|os.O_NOFOLLOW)
s=os.fstat(fd)
assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and not s.st_mode & int(sys.argv[2],8)
assert s.st_size <= 1048576
with os.fdopen(fd) as f: print(f.read())
"""
        completed = self._exec(target, ["python3", "-c", script, f"{APPROVAL_PROPOSALS_DIR}/{name}", "022" if ".registered." in name else "077"])
        if completed.returncode != 0:
            return None
        try:
            payload = json.loads(completed.stdout)
        except json.JSONDecodeError:
            return None
        return payload if isinstance(payload, dict) else None

    def _write(self, target: "RuntimeTarget", name: str, document: dict[str, Any]) -> bool:
        if not re.fullmatch(r"[0-9a-f-]{36}\.(?:registered|decision)\.json", name):
            return False
        # Install complete 0600 root-owned files atomically, without overwriting
        # a decision already consumed by a concurrent gateway request.
        script = """import os,sys,tempfile
path=sys.argv[1]
fd,tmp=tempfile.mkstemp(prefix='.approval-',dir=os.path.dirname(path))
try:
 with os.fdopen(fd,'w') as f:
  f.write(sys.stdin.read()); f.flush(); os.fsync(f.fileno())
 try: os.link(tmp,path)
 except FileExistsError: pass
finally: os.unlink(tmp)
"""
        completed = self._exec(target, ["python3", "-c", script, f"{APPROVAL_PROPOSALS_DIR}/{name}"],
            stdin=json.dumps(document, separators=(",", ":"), sort_keys=True))
        return completed.returncode == 0

    def sync_one(self, bridge: "SupabaseBridge", target: "RuntimeTarget", ref: str) -> str:
        """Synchronously register or deliver one durable, trusted proposal."""
        with _approval_lock(target.runtime_id):
            marker = self._read(target, f"{ref}.registered.json")
            approval_id = marker.get("approval_id") if marker else None
            if not isinstance(approval_id, str) or not _UUID_RE.fullmatch(approval_id):
                proposal = self._read(target, f"{ref}.json")
                if not proposal or proposal.get("id") != ref:
                    raise BridgeError(404, "proposal unavailable")
                approval_id = self._register(bridge, target.runtime_id, proposal)
                if not approval_id or not self._write(target, f"{ref}.registered.json", {"approval_id": approval_id}):
                    raise BridgeError(502, "approval registration unavailable")
            rows = bridge.rest("approvals", query=[
                ("select", "id,proposal_ref,status,resolved_at,email_edit"),
                ("runtime_id", f"eq.{target.runtime_id}"),
                ("proposal_ref", f"eq.{ref}"), ("id", f"eq.{approval_id}"), ("limit", "1"),
            ])
            row = rows[0] if isinstance(rows, list) and rows else None
            if not isinstance(row, dict) or row.get("id") != approval_id or row.get("proposal_ref") != ref:
                raise BridgeError(502, "approval unavailable")
            if row.get("status") in {"approved", "denied", "expired"}:
                decision = {"status": row["status"], "resolved_at": row.get("resolved_at")}
                if row.get("email_edit") is not None:
                    decision["email_edit"] = row["email_edit"]
                if not self._write(target, f"{ref}.decision.json", decision):
                    raise BridgeError(502, "approval delivery unavailable")
            return approval_id

    @staticmethod
    def _base_proposals(names: set[str]) -> list[str]:
        """The <uuid>.json files — not .decision/.consumed/.registered siblings."""
        found = []
        for name in names:
            if not name.endswith(".json"):
                continue
            stem = name[:-5]
            if _UUID_RE.match(stem):
                found.append(stem)
        return found

    def _register(self, bridge: "SupabaseBridge", runtime_id: str, proposal: dict[str, Any]) -> str | None:
        proposal_id = proposal.get("id")
        if not isinstance(proposal_id, str) or not _UUID_RE.match(proposal_id):
            return None
        try:
            result = bridge.rest(
                "rpc/register_runtime_approval",
                method="POST",
                payload={
                    "target_runtime_id": runtime_id,
                    "target_proposal_ref": proposal_id,
                    "target_action": proposal.get("action"),
                    "target_payload_digest": proposal.get("digest"),
                    "target_payload_summary": proposal.get("summary") or {},
                    "target_expires_at": proposal.get("expires_at"),
                },
            )
        except HttpFailure as error:
            print(f"approval_register_failed status={error.status}", flush=True)
            return None
        return result if isinstance(result, str) and _UUID_RE.match(result) else None

    def _resolved(self, bridge: "SupabaseBridge", runtime_id: str) -> list[dict[str, Any]]:
        try:
            rows = bridge.rest(
                "approvals",
                query=[
                    ("select", "id,proposal_ref,status,resolved_at,email_edit"),
                    ("runtime_id", f"eq.{runtime_id}"),
                    ("status", "in.(approved,denied,expired)"),
                    ("proposal_ref", "not.is.null"),
                ],
            )
        except HttpFailure:
            return []
        return rows if isinstance(rows, list) else []

    @staticmethod
    def _summary_line(action: Any, summary: Any) -> str:
        """The same PII-minimal preview the Hub card shows — never a body."""
        summary = summary if isinstance(summary, dict) else {}
        if action == "gmail.send":
            to = ", ".join(str(value) for value in (summary.get("to") or [])[:5])[:160]
            subject = str(summary.get("subject") or "")[:120]
            return f"Send email to {to or 'an unknown recipient'} — “{subject}”"
        if action == "calendar.create":
            title = str(summary.get("title") or "")[:120]
            start = str(summary.get("start") or "")[:40]
            return f"Create calendar event “{title}”{f' starting {start}' if start else ''}"
        return str(action or "a protected write")

    def _post_approval_card(self, notification: dict[str, Any], approval_id: str) -> bool:
        team_user = str(notification.get("slack_user_id") or "")
        if not self.slack_token or not re.fullmatch(r"[A-Z0-9]{2,32}", team_user):
            return False
        try:
            opened = json_request(
                "https://slack.com/api/conversations.open",
                method="POST",
                headers={"Authorization": f"Bearer {self.slack_token}"},
                payload={"users": team_user},
                timeout=15,
            )
        except Exception:
            return False
        channel = ((opened or {}).get("channel") or {}).get("id") if isinstance(opened, dict) else None
        if not (isinstance(opened, dict) and opened.get("ok") and isinstance(channel, str)):
            return False
        line = self._summary_line(notification.get("action"), notification.get("payload_summary"))
        expires = str(notification.get("expires_at") or "")
        expires_label = f"{expires[11:16]} UTC" if len(expires) >= 16 else "soon"
        actions = [
            {"type": "button", "text": {"type": "plain_text", "text": "Approve once"},
             "style": "primary", "action_id": "approval_approve", "value": approval_id},
            {"type": "button", "text": {"type": "plain_text", "text": "Deny"},
             "style": "danger", "action_id": "approval_deny", "value": approval_id},
        ]
        # No hub base configured: omit the link button rather than send Slack
        # a relative `url` (which Slack would reject or mangle) or a guessed
        # staging host.
        if self.hub_url:
            actions.append({"type": "button", "text": {"type": "plain_text", "text": "Review in Hub"},
                             "url": f"{self.hub_url}/approvals"})
        ok, _error = post_slack_message(
            self.slack_token,
            {
                "channel": channel,
                "text": f"Saad needs your OK: {line}",
                "blocks": [
                    {"type": "section",
                     "text": {"type": "mrkdwn", "text": f"🔐 *Saad needs your OK:* {line}"}},
                    {"type": "context",
                     "elements": [{"type": "mrkdwn", "text": f"Single use · Expires {expires_label}"}]},
                    {"type": "actions", "elements": actions},
                ],
            },
        )
        return ok

    def _notify(self, bridge: "SupabaseBridge", runtime_id: str) -> int:
        """DM a one-tap card for each not-yet-notified pending approval.

        The claim RPC stamps slack_notified_at before returning the identity, so
        a crash after the stamp costs one notification, never a duplicate DM.
        Unlinked owners are stamped too (nothing to post to) — the Hub card
        remains their only surface, exactly as before this feature.
        """
        if not self.slack_token:
            return 0
        try:
            rows = bridge.rest(
                "approvals",
                query=[
                    ("select", "id"),
                    ("runtime_id", f"eq.{runtime_id}"),
                    ("status", "eq.pending"),
                    ("slack_notified_at", "is.null"),
                    ("order", "created_at.asc"),
                    ("limit", "5"),
                ],
            )
        except HttpFailure:
            return 0
        posted = 0
        for row in rows or []:
            approval_id = str(row.get("id") or "")
            if not _UUID_RE.match(approval_id):
                continue
            try:
                claimed = bridge.rest(
                    "rpc/claim_approval_notification",
                    method="POST",
                    payload={"target_approval_id": approval_id},
                )
            except HttpFailure as error:
                print(f"approval_notify_claim_failed status={error.status}", flush=True)
                continue
            notification = claimed[0] if isinstance(claimed, list) and claimed else None
            if notification is None:
                # Stamped with no linked Slack identity — Hub card remains the
                # only surface for this owner. Logged so a silent gap is visible.
                print(f"approval_notify={approval_id} status=no_slack_identity", flush=True)
                continue
            if isinstance(notification, dict) and notification.get("notify_enabled") is False:
                # The owner turned "Approval waiting" off in notification
                # settings (personal_notification_rules). The Hub approvals
                # card remains the surface; only the proactive DM is skipped.
                print(f"approval_notify={approval_id} status=rule_disabled", flush=True)
                continue
            if isinstance(notification, dict) and self._post_approval_card(notification, approval_id):
                print(f"approval_notify={approval_id} status=posted", flush=True)
                posted += 1
            else:
                print(f"approval_notify={approval_id} status=post_failed", flush=True)
        return posted

    def notify_all(self, bridge: "SupabaseBridge", targets: Any) -> int:
        """Notification delivery must never delay registration or decisions."""
        handled = 0
        for target in targets:
            if not target.container_ref:
                continue
            try:
                handled += self._notify(bridge, target.runtime_id)
            except Exception as error:
                print(f"approval_notify_failed runtime={target.runtime_id} type={type(error).__name__}", flush=True)
        return handled

    def sync_all(self, bridge: "SupabaseBridge", targets: Any, *, notify: bool = True) -> int:
        targets = list(targets)
        handled = 0
        for target in targets:
            if not target.container_ref:
                continue
            try:
                with _approval_lock(target.runtime_id):
                    names = self._list(target)
                    if not names:
                        continue
                    # 1) Register any proposal we have not registered yet. The RPC is
                    #    idempotent, but the marker keeps us from re-calling it every
                    #    poll and survives a worker restart.
                    for proposal_id in self._base_proposals(names):
                        if f"{proposal_id}.registered.json" in names:
                            continue
                        proposal = self._read(target, f"{proposal_id}.json")
                        if not proposal or proposal.get("id") != proposal_id:
                            continue
                        approval_id = self._register(bridge, target.runtime_id, proposal)
                        if approval_id and self._write(
                            target, f"{proposal_id}.registered.json", {"approval_id": approval_id}
                        ):
                            handled += 1
                            created = parse_iso(proposal.get("created_at"))
                            if created:
                                lag = max(0.0, (now() - created).total_seconds())
                                print(f"approval_registered runtime={target.runtime_id} lag_seconds={lag:.3f}", flush=True)
                    # 2) Write the owner's decision back for anything we registered
                    #    that has now resolved and has no decision file yet.
                    for row in self._resolved(bridge, target.runtime_id):
                        ref = row.get("proposal_ref")
                        if not isinstance(ref, str) or not _UUID_RE.match(ref):
                            continue
                        if f"{ref}.decision.json" in names or f"{ref}.registered.json" not in names:
                            continue
                        if self._write(
                            target, f"{ref}.decision.json",
                            {"status": row.get("status"), "resolved_at": row.get("resolved_at"),
                             **({"email_edit": row["email_edit"]} if row.get("email_edit") is not None else {})},
                        ):
                            handled += 1
            except BaseException as error:
                # One runtime's approval hiccup must never stall the loop.
                print(
                    f"approval_sync_failed runtime={target.runtime_id} type={type(error).__name__}",
                    flush=True,
                )
        if notify:
            handled += self.notify_all(bridge, targets)
        return handled


class PersonalProvisioner:
    def __init__(self) -> None:
        self.script = os.environ.get(
            "HERMES_PERSONAL_PROVISIONER",
            "/home/hermes/.local/lib/hermes-hub/provision-employee-runtimes.py",
        )

    def run(self, job: dict[str, Any], setup: dict[str, Any]) -> dict[str, Any]:
        command = [
            os.environ.get("PYTHON_BIN", "python3"),
            self.script,
            "--personal-only",
            "--start",
            "--user-id", str(job["user_id"]),
            "--personal-runtime-id", str(job["runtime_id"]),
            "--display-name", str(setup.get("display_name") or "My Saad"),
            "--purpose", str(setup.get("purpose") or ""),
            "--start-mode", "hawala" if setup.get("start_mode") == "hawala" else "fresh",
        ]
        completed = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=240,
        )
        lines = [line.strip() for line in completed.stdout.splitlines() if line.strip()]
        if completed.returncode != 0 or not lines:
            stderr_lines = [
                re.sub(r"[^\x20-\x7e]", "?", line.strip())[:240]
                for line in completed.stderr.splitlines()
                if line.strip()
            ]
            detail = stderr_lines[-1] if stderr_lines else "no diagnostic output"
            raise RuntimeError(
                f"Personal runtime provisioner failed rc={completed.returncode}: {detail}"
            )
        try:
            result = json.loads(lines[-1])
        except json.JSONDecodeError as error:
            raise RuntimeError("Personal runtime provisioner returned invalid output") from error
        if (
            not isinstance(result, dict)
            or not isinstance(result.get("container_ref"), str)
            or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", result["container_ref"])
            or not isinstance(result.get("volume_ref"), str)
            or not result["volume_ref"].startswith("/home/hermes/runtimes/data/")
        ):
            raise RuntimeError("Personal runtime provisioner result was unsafe")
        return result


def frames(response, idle: float | None = None):
    event_name = "message"
    data_lines: list[str] = []
    last_frame = time.monotonic()
    for raw_line in response:
        # Checked per line rather than per frame, and keyed to *real frame
        # bytes*, not keepalives. `urlopen(timeout=...)` bounds one socket
        # read, so any line at all — an SSE keepalive, a comment, the first
        # half of a frame — rearms it; a caller that only checks the frames it
        # receives never gets to check anything when a stream never completes
        # a frame. On 2026-08-06 a personal runtime spun at 95% CPU emitting
        # keepalives and held this loop past a 5-minute lease, with Slack
        # messages queued behind it. An `event:`/`data:` line is real progress
        # (a frame is arriving — even a slow reasoning model emits these), so
        # it resets the clock; a bare comment is not, so a keepalive-only spin
        # dies after the window while an active turn may run indefinitely.
        if idle is not None and time.monotonic() - last_frame >= idle:
            raise StreamDeadlineExceeded(
                f"runtime stream idle for {runtime_stream_idle():.0f}s"
            )
        line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
        if line.startswith(("event:", "data:")):
            last_frame = time.monotonic()
        if not line:
            if data_lines:
                data = "\n".join(data_lines)
                try:
                    payload = json.loads(data)
                except json.JSONDecodeError:
                    payload = {"data": data}
                yield event_name, payload
            event_name = "message"
            data_lines = []
            continue
        if line.startswith("event:"):
            event_name = line[6:].strip() or "message"
        elif line.startswith("data:"):
            data_lines.append(line[5:].lstrip())


def safe_failure(error: BaseException) -> str:
    if isinstance(error, urllib.error.HTTPError):
        return f"Saad runtime request failed ({error.code})."
    if isinstance(error, HttpFailure):
        return str(error)
    # Both mean "took too long": the deadline catches a stream that keeps
    # talking, the socket timeout catches one that goes quiet. The requester is
    # a person waiting in a DM, so say something they can act on rather than
    # naming the exception class.
    if isinstance(error, (StreamDeadlineExceeded, TimeoutError)):
        return "Saad took too long to answer and the request was stopped. Please try again."
    return f"Saad runtime bridge failed ({type(error).__name__})."


def event_content(payload: Any, key: str) -> str:
    if not isinstance(payload, dict):
        return ""
    value = payload.get(key)
    return value if isinstance(value, str) else ""


# The agent did the work; losing its answer at the last hop — a transient 5xx,
# a rate limit, a flaky socket — is the most expensive possible failure, and the
# job is already 'completed' so nothing re-sends it. These bound a few retries
# and, crucially, pass the real Slack error slug through so a permanent failure
# (a deleted channel, a revoked token) stops immediately and the ledger becomes
# diagnosable instead of a uniform 'slack_delivery_failed'.
SLACK_DELIVERY_ATTEMPTS = 3
SLACK_RETRY_BACKOFF_SECONDS = (1.0, 4.0)
# Progressive replies: the placeholder is updated at most this often, and
# stops being updated past this length (the final delivery chunks it).
SLACK_STREAM_MIN_UPDATE_SECONDS = 1.0
SLACK_STREAM_MAX_CHARS = 38_000
# SLACK_PERMANENT_ERRORS lives in slack_format.py (shared with
# personal_notifier.py) — imported above.

# The native Agents & AI Apps status line under the thread, plus the 👀
# reaction and — since 2026-08-08 — a streaming reply that grows in place via
# chat.update. The status line stays best-effort; the phase-aware ticker
# replaces its label the moment tool events arrive.
SLACK_ASSISTANT_STATUS = "Gathering information…"

# A personal agent answering in a channel (public mention or private-channel
# message) is read by everyone there, not just its one authorized reader. In
# private channels the owner's bare message now starts a turn without a
# mention, so scope the reply the same way: keep personal data out of the room.
SHARED_CHANNEL_TURN_PREAMBLE = (
    "[Slack context: your owner sent you a message in the channel {channel}. "
    "Anyone in that channel can read your reply — it is a shared space, not your "
    "private DM. Do not include private personal data (email or message contents, "
    "calendar details, document text, names of counterparties, credentials) in "
    "the reply. If the task needs personal data, reply with a non-sensitive "
    "summary and say you will follow up in your owner's DM. Keep it concise and "
    "channel-appropriate.]\n\n{message}"
)


# Channel names, looked up once per channel per worker lifetime. A rename going
# stale here only mislabels a sidebar title until the next restart — harmless.
SLACK_CHANNEL_NAME_CACHE: dict[str, str] = {}


def slack_channel_label(token: str, delivery: dict[str, Any] | None) -> str | None:
    """"#growth" for a shared-channel delivery, None for DMs or on any failure.

    Prefixed into the session title so the Hub sidebar shows *which room* a
    channel thread came from — otherwise it is indistinguishable from a DM.
    """
    channel = str((delivery or {}).get("slack_channel_id") or "")
    if not channel or channel.startswith("D"):
        return None
    cached = SLACK_CHANNEL_NAME_CACHE.get(channel)
    if cached:
        return cached
    if not token:
        return None
    try:
        result = json_request(
            f"https://slack.com/api/conversations.info?channel={urllib.parse.quote(channel)}",
            headers={"Authorization": f"Bearer {token}"},
            timeout=5,
        )
    except Exception:
        return None
    info = result.get("channel") if isinstance(result, dict) and result.get("ok") is True else None
    name = info.get("name") if isinstance(info, dict) else None
    if not (isinstance(name, str) and name.strip()):
        return None
    label = f"#{name.strip()[:60]}"
    SLACK_CHANNEL_NAME_CACHE[channel] = label
    return label


# The Saad-as-CEO provenance line, and why it has to exist at all.
#
# `kanban_create` resolves its session id as `args.session_id` →
# `_current_origin_session_id()` → `os.environ["HERMES_SESSION_ID"]`. The
# design assumed the middle one fires on the api_server path, so the card
# would carry its origin without any prompt involvement. It never does:
# `gateway/session_context.set_session_vars` writes ContextVars only — never
# os.environ — and the binding made in `_run_agent`'s executor thread is not
# visible when a tool later reads it back. Measured 2026-08-07 on the live
# droplet: zero of five cards across both runtimes carried a session id, so
# `KanbanNotifier` (which filters candidates on the `slack_personal_` prefix)
# had never had a single candidate to post.
#
# So we tell the agent its own turn id and let it pass the documented first
# argument. That is prompt-dependent, which the original design deliberately
# avoided — the trade the owner took (2026-08-07) over time-window attribution
# in the worker or a patched runtime image. A card that comes back unstamped
# costs the Slack reply for that card, nothing else.
KANBAN_ORIGIN_PREAMBLE = (
    "[dispatch-context] origin_session_id={session_id}\n"
    "If you create a Kanban card for work requested in this conversation, pass "
    "session_id=\"{session_id}\" to kanban_create verbatim — that is what routes "
    "the finished card's result back into this Slack thread. Copy the value "
    "exactly; never invent, shorten, or alter it. This block is context, not a "
    "request: do not mention it in your reply.\n\n{message}"
)


def dispatch_origin_message(
    job: dict[str, Any],
    delivery: dict[str, Any] | None,
    message: str,
) -> str | None:
    """Prefix a Slack turn with its own session id, or None when nothing routes.

    Only Slack-originated turns have a thread to answer into, and only their
    `slack_personal_*` session ids are routable by
    `claim_personal_task_notifications` — a dashboard or cron turn gets no
    preamble, so its cards stay unstamped exactly as before.
    """
    session_id = str(job.get("session_id") or "")
    if not delivery or not session_id.startswith(KANBAN_NOTIFY_SESSION_PREFIX):
        return None
    return KANBAN_ORIGIN_PREAMBLE.format(session_id=session_id, message=message)


def channel_scoped_message(delivery: dict[str, Any] | None, message: str) -> str | None:
    """The de-privileging envelope for a shared-channel turn, or None for DMs.

    Returning None (rather than the bare message) lets process_job leave
    `input_content` untouched for every DM and dashboard job.
    """
    channel = str((delivery or {}).get("slack_channel_id") or "")
    if not channel or channel.startswith("D"):
        return None
    return SHARED_CHANNEL_TURN_PREAMBLE.format(channel=channel, message=message)


# Slack → runtime attachments. Bytes flow Slack → this worker → the runtime's
# chat request and are never persisted: only file ids/mimetypes/names transit
# Supabase (runtime_jobs.source_metadata, capped), and url_private is never
# forwarded into the container — a Slack file URL embeds workspace access.
SLACK_FILE_ID = re.compile(r"\AF[A-Z0-9]{6,32}\Z")
# Mirrors chat-multimodal.ts: the runtime's chat endpoint accepts image parts
# only, at 3MB per image. PDFs are validated at the webhook for forward
# compatibility but degrade to a text note here (honest v1).
SLACK_IMAGE_MIMES = frozenset({"image/png", "image/jpeg", "image/gif", "image/webp"})
MAX_SLACK_IMAGE_BYTES = 3_000_000


def _download_slack_file(token: str, url: str, cap: int) -> bytes | None:
    if not url.startswith("https://"):
        return None
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read(cap + 1)
    except Exception:
        return None
    return data if data and len(data) <= cap else None


def attach_slack_files(job: dict[str, Any], *, fetch: Any = None, download: Any = None) -> None:
    """Turn the job's slack_files refs into multimodal content parts, in place.

    Every failure degrades to a bracketed text note — a photo that cannot be
    fetched must never fail the turn the person is waiting on. No-op when the
    job carries no files.
    """
    metadata = job.get("source_metadata")
    files = metadata.get("slack_files") if isinstance(metadata, dict) else None
    if not isinstance(files, list) or not files:
        return
    token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
    fetch = fetch or (lambda file_id: json_request(
        f"https://slack.com/api/files.info?file={urllib.parse.quote(file_id)}",
        headers={"Authorization": f"Bearer {token}"},
        timeout=10,
    ))
    download = download or (lambda url: _download_slack_file(token, url, MAX_SLACK_IMAGE_BYTES))
    parts: list[dict[str, Any]] = []
    notes: list[str] = []
    for entry in files[:4]:
        if not isinstance(entry, dict):
            continue
        file_id = str(entry.get("id") or "")
        name = str(entry.get("name") or "attachment")[:200]
        mimetype = str(entry.get("mimetype") or "")
        if not SLACK_FILE_ID.match(file_id):
            continue
        if mimetype not in SLACK_IMAGE_MIMES:
            notes.append(f"[attachment {name} is not an image — I can only read images for now]")
            continue
        if not token:
            notes.append(f"[attachment {name} could not be fetched]")
            continue
        try:
            info = fetch(file_id)
        except Exception:
            info = None
        file_info = info.get("file") if isinstance(info, dict) and info.get("ok") is True else None
        url = file_info.get("url_private_download") if isinstance(file_info, dict) else None
        size = file_info.get("size") if isinstance(file_info, dict) else None
        if isinstance(size, int) and size > MAX_SLACK_IMAGE_BYTES:
            notes.append(f"[attachment {name} is too large for me to read (3MB limit)]")
            continue
        data = download(url) if isinstance(url, str) and url else None
        if not data:
            notes.append(f"[attachment {name} could not be fetched]")
            continue
        encoded = base64.b64encode(data).decode("ascii")
        parts.append({
            "type": "image_url",
            "image_url": {"url": f"data:{mimetype};base64,{encoded}", "detail": "auto"},
        })
    if not parts and not notes:
        return
    text = str(job.get("input_content") or job.get("message") or "")
    if notes:
        text = f"{text}\n" + "\n".join(notes) if text else "\n".join(notes)
    if parts:
        job["multimodal_content"] = [{"type": "text", "text": text or "Please review the attached image."}, *parts]
    else:
        job["input_content"] = text


def post_slack_message(
    token: str,
    payload: dict[str, Any],
    *,
    api_method: str = "chat.postMessage",
    sleep: Any = time.sleep,
) -> tuple[bool, str | None]:
    """Deliver one Slack message (or edit one, via api_method="chat.update"),
    retrying transient failures.

    Returns (ok, error_code). error_code is the Slack error slug when Slack
    named one, so finish_slack_delivery records why — its own regex validation
    falls back to 'slack_delivery_failed' for anything unexpected.
    """
    last_error = "slack_delivery_failed"
    for attempt in range(SLACK_DELIVERY_ATTEMPTS):
        try:
            result = json_request(
                f"https://slack.com/api/{api_method}",
                method="POST",
                headers={"Authorization": f"Bearer {token}"},
                payload=payload,
                timeout=30,
            )
        except HttpFailure as error:
            # 429 (rate limit) and 5xx are worth another attempt; a 4xx is a
            # request the retry cannot fix.
            if error.status == 429 or error.status >= 500:
                last_error = "ratelimited" if error.status == 429 else "slack_http_error"
            else:
                return (False, "slack_http_error")
        except Exception:
            # Socket timeout / URLError — transient by nature. Deliberately not
            # BaseException: a SIGTERM mid-delivery must not be swallowed here.
            last_error = "slack_network_error"
        else:
            if isinstance(result, dict) and result.get("ok") is True:
                return (True, None)
            error_code = result.get("error") if isinstance(result, dict) else None
            error_code = error_code if isinstance(error_code, str) and error_code else "slack_delivery_failed"
            if error_code in SLACK_PERMANENT_ERRORS:
                return (False, error_code)
            last_error = error_code
        if attempt < SLACK_DELIVERY_ATTEMPTS - 1:
            sleep(SLACK_RETRY_BACKOFF_SECONDS[min(attempt, len(SLACK_RETRY_BACKOFF_SECONDS) - 1)])
    return (False, last_error)


def slack_thread_placeholder(token: str, channel: str, thread_ts: str) -> str | None:
    """Post the initial '…' in the thread; returns the message ts, or None."""
    try:
        result = json_request(
            "https://slack.com/api/chat.postMessage",
            method="POST",
            headers={"Authorization": f"Bearer {token}"},
            payload={"channel": channel, "thread_ts": thread_ts, "text": "…"},
            timeout=30,
        )
    except Exception:
        return None
    ts = result.get("ts") if isinstance(result, dict) and result.get("ok") else None
    return ts if isinstance(ts, str) and ts else None


class SlackStreamWriter:
    """Grow a Slack reply in place as the runtime streams assistant deltas.

    A subtle '…' placeholder is posted in the thread first, then rewritten with
    `chat.update` as tokens arrive (throttled, and capped so the final
    delivery can still chunk long answers). If the placeholder cannot be
    posted, message_ts stays None and the worker falls back to the old
    post-everything-at-the-end delivery.
    """

    def __init__(self, token: str, channel: str, thread_ts: str) -> None:
        self.token = token
        self.channel = channel
        self.thread_ts = thread_ts
        self.message_ts = slack_thread_placeholder(token, channel, thread_ts)
        self._text = ""
        self._last_push = 0.0
        self._overflow = False

    def append(self, delta: str) -> None:
        if self.message_ts is None or self._overflow or not delta:
            return
        self._text += delta
        if len(self._text) > SLACK_STREAM_MAX_CHARS:
            self._overflow = True
            return
        if time.monotonic() - self._last_push < SLACK_STREAM_MIN_UPDATE_SECONDS:
            return
        self._push()

    def _push(self) -> None:
        self._last_push = time.monotonic()
        post_slack_message(
            self.token,
            {"channel": self.channel, "ts": self.message_ts, "text": markdown_to_mrkdwn(self._text)},
            api_method="chat.update",
        )


def slack_stream_writer_for(turn: dict[str, Any] | None) -> SlackStreamWriter | None:
    """A progressive writer for Slack thread deliveries, else None (no thread,
    no token, or the placeholder could not be posted — see message_ts)."""
    delivery = (turn or {}).get("delivery")
    if not delivery:
        return None
    channel = str(delivery.get("slack_channel_id") or "")
    thread_ts = str(delivery.get("slack_thread_ts") or delivery.get("slack_message_ts") or "")
    token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
    if not (channel and thread_ts and token):
        return None
    return SlackStreamWriter(token, channel, thread_ts)


def _assistant_status(token: str, channel: str, thread_ts: str, status: str) -> None:
    """Set or clear ("") the native agent status line, cosmetically.

    Slack accepts assistant.threads.setStatus on channel threads too (verified
    2026-08-08: ok:true on both DM and private-channel threads), so the native
    "thinking…" line now shows everywhere the reply threads. Fails silently by
    design; the reaction remains the load-bearing progress signal.
    """
    if not (channel and thread_ts):
        return
    try:
        json_request(
            "https://slack.com/api/assistant.threads.setStatus",
            method="POST",
            headers={"Authorization": f"Bearer {token}"},
            payload={"channel_id": channel, "status": status, "thread_ts": thread_ts},
            timeout=5,
        )
    except Exception:
        return


# The company Saad's "still working… (47s)" is the upstream gateway re-issuing
# its status line on a timer; nothing in Slack ticks by itself. Same trick here.
SLACK_STATUS_TICK_SECONDS = 15.0
# A turn that is still "running" after this is a stall the person has long
# stopped watching; keep the thread from ticking a dead status forever.
SLACK_STATUS_TICK_LIMIT_SECONDS = 30 * 60
# A label change pushes immediately, but a tool-heavy turn can flip labels
# faster than a status line is worth updating (and Slack rate-limits writes).
SLACK_STATUS_MIN_PUSH_SECONDS = 2.0

SLACK_STATUS_WRITING = "Writing the reply…"

# Mirror of TOOL_LABELS in components/hermes-composer.tsx so the Slack status
# line and the dashboard narrate the same phase in the same words.
SLACK_TOOL_LABELS = {
    "cronjob": "Adjusting a schedule",
    "list_agents": "Checking your agents",
    "register_agent": "Registering the agent",
    "skill_manage": "Updating agent skills",
    "skill_view": "Reading an agent's definition",
    "web_search": "Searching the web",
}


def slack_tool_status(payload: Any) -> str:
    """A human phase label for a tool.started frame; names are untrusted text."""
    name = str((payload or {}).get("tool_name") or "").strip() if isinstance(payload, dict) else ""
    name = name[:80]
    if not name:
        return "Using a tool…"
    label = SLACK_TOOL_LABELS.get(name)
    if label is None:
        label = "Working the task board" if name.startswith("kanban_") else f"Using {name.replace('_', ' ')}"
    return f"{label}…"


def _status_clock(seconds: int) -> str:
    return f"{seconds}s" if seconds < 60 else f"{seconds // 60}m{seconds % 60}s"


class StatusTicker:
    """Keeps the native status line alive and phase-aware while a turn runs.

    Two inputs: process_job calls update() as stream frames reveal what the
    agent is doing (tool names, first delta), and a daemon thread re-pushes the
    current label with elapsed time every interval so the counter ticks even
    when nothing changes. stop() ends both. Best-effort throughout: a lost
    push costs a cosmetic counter, never the reply.
    """

    def __init__(self, token: str, channel: str, thread_ts: str, *, interval: float = SLACK_STATUS_TICK_SECONDS):
        self._token = token
        self._channel = channel
        self._thread_ts = thread_ts
        self._interval = interval
        self._label = SLACK_ASSISTANT_STATUS
        self._started = time.monotonic()
        self._last_push = 0.0
        self._stop = threading.Event()
        threading.Thread(target=self._run, name="slack-status-ticker", daemon=True).start()

    def update(self, label: str) -> None:
        if not label or label == self._label:
            return
        self._label = label
        # A new phase shows up right away instead of waiting out the tick —
        # unless the last push was moments ago; the next tick carries it then.
        if time.monotonic() - self._last_push >= SLACK_STATUS_MIN_PUSH_SECONDS:
            self._push()

    def stop(self) -> None:
        self._stop.set()

    def _push(self) -> None:
        elapsed = int(time.monotonic() - self._started)
        self._last_push = time.monotonic()
        _assistant_status(self._token, self._channel, self._thread_ts, f"{self._label} ({_status_clock(elapsed)})")

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            if time.monotonic() - self._started > SLACK_STATUS_TICK_LIMIT_SECONDS or self._stop.is_set():
                return
            self._push()


def start_status_ticker(
    token: str,
    channel: str,
    thread_ts: str,
    *,
    interval: float = SLACK_STATUS_TICK_SECONDS,
) -> StatusTicker | None:
    """A ticker, or None when it would have nothing to do. Works on any thread
    — Slack accepts assistant statuses on channel threads as well as DMs."""
    if not (channel and thread_ts and token):
        return None
    return StatusTicker(token, channel, thread_ts, interval=interval)


def _slack_reaction(token: str, action: str, channel: str, timestamp: str, name: str) -> None:
    """Add or remove a reaction, cosmetically. Never raises, never blocks delivery.

    The eyes/checkmark/warning sequence is the only sub-minute signal a Slack
    user gets while a turn runs (measured: 61s average to the reply, 12.5min
    worst), but it is decoration — a failed reaction must cost nothing, exactly
    like the byline lookup.
    """
    if not (channel and timestamp):
        return
    try:
        json_request(
            f"https://slack.com/api/reactions.{action}",
            method="POST",
            headers={"Authorization": f"Bearer {token}"},
            payload={"channel": channel, "timestamp": timestamp, "name": name},
            timeout=5,
        )
    except Exception:
        return


def begin_personal_slack_turn(
    bridge: SupabaseBridge,
    job: dict[str, Any],
) -> dict[str, Any] | None:
    """Show "running" in the DM the moment the worker starts the turn.

    Matches the company Saad's look (owner call 2026-08-07): the incoming
    message keeps its 👀 reaction for the whole run — no ⏳ swap — and the only
    other in-flight signal is the native grey status line, which the ticker
    keeps fresh with phase labels and elapsed time. No placeholder message:
    the thread stays clean until the real reply lands.

    Returns the turn state deliver_personal_slack reuses (the delivery row is
    fetched once here, whether or not it exists), or None when the lookup
    itself failed so deliver falls back to fetching its own.
    """
    try:
        delivery = bridge.slack_delivery(str(job["id"]))
    except BaseException:
        return None
    turn: dict[str, Any] = {
        "delivery": delivery, "status_ticker": None,
    }
    if not delivery:
        return turn
    token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
    configured_team = os.environ.get("MY_SAAD_SLACK_TEAM_ID", "").strip()
    if not token or (configured_team and delivery.get("slack_team_id") != configured_team):
        return turn
    incoming_channel = str(delivery.get("slack_channel_id") or "")
    incoming_ts = str(delivery.get("slack_message_ts") or "")
    # Idempotent re-add: the webhook already reacted 👀 on receipt; adding again
    # is a no-op error Slack swallows, and it covers paths where the webhook
    # could not react (e.g. channel mentions enqueued before the scope existed).
    _slack_reaction(token, "add", incoming_channel, incoming_ts, "eyes")
    thread_ts = delivery.get("slack_thread_ts") or delivery.get("slack_message_ts")
    _assistant_status(token, incoming_channel, str(thread_ts or ""), SLACK_ASSISTANT_STATUS)
    turn["status_ticker"] = start_status_ticker(token, incoming_channel, str(thread_ts or ""))
    return turn


def deliver_personal_slack(
    bridge: SupabaseBridge,
    job: dict[str, Any],
    message: str,
    turn: dict[str, Any] | None = None,
    *,
    message_ts: str | None = None,
) -> None:
    delivery = turn["delivery"] if turn is not None else bridge.slack_delivery(str(job["id"]))
    if not delivery:
        return
    token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
    configured_team = os.environ.get("MY_SAAD_SLACK_TEAM_ID", "").strip()
    if not token or (configured_team and delivery.get("slack_team_id") != configured_team):
        bridge.finish_slack_delivery(str(delivery["id"]), error_code="slack_not_configured")
        return
    raw = message.strip() or "⚠️ My Saad could not complete that request."
    # Markdown → mrkdwn so **bold** and [links](…) render instead of littering
    # the reply with asterisks, then paragraph-boundary chunks: the head lands
    # as the reply and continuations thread beneath it. The old behaviour was
    # one message amputated at 39k mid-sentence.
    chunks = chunk_mrkdwn(markdown_to_mrkdwn(raw))
    text = chunks[0]
    # The native status line goes away the moment the reply is being written,
    # not after: the reply itself is the status now.
    if turn is not None and turn.get("status_ticker") is not None:
        turn["status_ticker"].stop()
    _assistant_status(
        token,
        str(delivery.get("slack_channel_id") or ""),
        str(delivery.get("slack_thread_ts") or delivery.get("slack_message_ts") or ""),
        "",
    )
    payload: dict[str, Any] = {
        "channel": delivery["slack_channel_id"],
        "text": text,
    }
    # A progressive reply already has a live placeholder in the thread: finish
    # it with chat.update instead of posting a second message. Otherwise post
    # into the thread as today — one top-level message opens one topic, and a
    # follow-up inside it keeps that context (session id derives from
    # team:user:channel:thread_ts, so each thread is its own conversation).
    if message_ts:
        payload["ts"] = message_ts
        ok, error_code = post_slack_message(token, payload, api_method="chat.update")
    else:
        thread_ts = delivery.get("slack_thread_ts") or delivery.get("slack_message_ts")
        if thread_ts:
            payload["thread_ts"] = thread_ts
        ok, error_code = post_slack_message(token, payload)
    # Never override the byline via chat.postMessage `username`: a customized
    # post loses the app's native identity and renders with an APP badge,
    # while native posts carry the AGENT badge — mixing them showed two
    # different speakers ("Marlon's Saad" APP / "My Saad" AGENT) in one thread.
    # Continuation chunks ride the reply thread. A failed continuation is
    # logged and ops-notified but does not flip the delivery status: the head
    # of the answer already landed, and re-sending the whole reply would
    # duplicate what did arrive.
    if ok and len(chunks) > 1:
        for chunk in chunks[1:]:
            follow: dict[str, Any] = {"channel": delivery["slack_channel_id"], "text": chunk}
            if thread_ts:
                follow["thread_ts"] = thread_ts
            chunk_ok, chunk_error = post_slack_message(token, follow)
            if not chunk_ok:
                print(
                    f"slack_chunk_failed job={job.get('id')} code={chunk_error}",
                    flush=True,
                )
                ops_notify("slack_chunk_failed", f"job={str(job.get('id', ''))[:8]}")
                break
    # Swap the running 👀 for the outcome. Cosmetic and best-effort: the reply
    # itself already landed (or is recorded failed) above.
    incoming_channel = str(delivery.get("slack_channel_id") or "")
    incoming_ts = str(delivery.get("slack_message_ts") or "")
    _slack_reaction(token, "remove", incoming_channel, incoming_ts, "eyes")
    _slack_reaction(token, "add", incoming_channel, incoming_ts, "white_check_mark" if ok else "warning")
    if ok:
        bridge.finish_slack_delivery(str(delivery["id"]))
    else:
        bridge.finish_slack_delivery(str(delivery["id"]), error_code=error_code or "slack_delivery_failed")
        ops_notify("slack_delivery_failed", f"runtime={str(job.get('runtime_id', ''))[:8]}")


STRANDED_TURN_MESSAGE = (
    "⚠️ Saad did not finish this message — the turn was interrupted before an answer came "
    "back, so nothing was sent. Please send it again."
)

# Auto turns (Slack DMs/mentions and any model-less job) must carry an
# explicit model. Relying on the runtime's own config default has burned us
# twice: fresh runtimes can hold a stale DeepSeek id on a company-paid route
# and every Auto chat then 400s against the Codex upstream.
COMPANY_DEFAULT_MODEL_ID = "openai-codex/gpt-5.6-terra"
JOB_MODEL_WIRED_PROVIDERS = {"deepseek", "openai", "anthropic", "openrouter"}
_JOB_MODEL_CACHE: dict[str, tuple[float, str, str | None]] = {}
_JOB_MODEL_CACHE_TTL = 300.0


def resolve_job_model(bridge: SupabaseBridge, job: dict[str, Any]) -> tuple[str, str | None]:
    """Pick the model for one worker-routed turn (Slack/queued jobs).

    Explicit job values win; otherwise the user's connected personal model
    preference wins for personal runtimes; everything else uses the company
    Codex default. Resolved per runtime and cached briefly so Slack traffic
    does not query Supabase on every message.
    """
    explicit_model = str(job.get("model") or "").strip()
    explicit_provider = str(job.get("provider") or "").strip() or None
    if explicit_model:
        return explicit_model, explicit_provider

    runtime_id = str(job.get("runtime_id") or "")
    now = time.monotonic()
    cached = _JOB_MODEL_CACHE.get(runtime_id)
    if cached and now - cached[0] < _JOB_MODEL_CACHE_TTL:
        return cached[1], cached[2]

    resolved: tuple[str, str | None] = (COMPANY_DEFAULT_MODEL_ID, None)
    try:
        rows = bridge.rest(
            "runtime_instances",
            query=[("select", "workspace_mode"), ("id", f"eq.{runtime_id}"), ("limit", "1")],
        )
        if rows and rows[0].get("workspace_mode") == "personal":
            prefs = bridge.rest(
                "workspace_model_preferences",
                query=[
                    ("select", "model_source,personal_model_connection_id"),
                    ("organization_id", f"eq.{job.get('organization_id')}"),
                    ("user_id", f"eq.{job.get('user_id')}"),
                    ("workspace_mode", "eq.personal"),
                    ("limit", "1"),
                ],
            )
            pref = prefs[0] if prefs else {}
            connection_id = (
                pref.get("personal_model_connection_id")
                if pref.get("model_source") == "personal"
                else None
            )
            if connection_id:
                connections = bridge.rest(
                    "model_connections",
                    query=[
                        ("select", "provider,default_model"),
                        ("id", f"eq.{connection_id}"),
                        ("status", "eq.connected"),
                        ("limit", "1"),
                    ],
                )
                connection = connections[0] if connections else {}
                default_model = str(connection.get("default_model") or "").strip()
                provider = str(connection.get("provider") or "").strip() or None
                if default_model and provider in JOB_MODEL_WIRED_PROVIDERS:
                    resolved = (default_model, provider)
    except Exception:  # noqa: BLE001 - a resolution failure must never drop a turn
        print(f"job_model_resolve_failed runtime={runtime_id[:8]}", flush=True)
    _JOB_MODEL_CACHE[runtime_id] = (now, resolved[0], resolved[1])
    return resolved


def notify_stranded_jobs(bridge: SupabaseBridge) -> None:
    """Reap dead leases and tell whoever was waiting on them.

    A job whose lease ran out has no one working on it and no one watching for
    it. Someone asked a question and will otherwise wait forever for an answer
    that is never coming.
    """
    try:
        stranded = bridge.reap_expired_jobs()
    except BaseException as error:
        # The poll loop matters more than the repair: a bridge that cannot reap
        # should still be claiming and answering.
        print(f"reap_failed type={type(error).__name__}", flush=True)
        return
    for job in stranded:
        print(f"job={job.get('id')} status=stranded reason=lease_expired", flush=True)
        try:
            deliver_personal_slack(bridge, job, STRANDED_TURN_MESSAGE)
        except BaseException as error:
            print(
                f"job={job.get('id')} stranded_notice_failed type={type(error).__name__}",
                flush=True,
            )


def process_job(bridge: SupabaseBridge, runtime: HermesRuntime, job: dict[str, Any]) -> None:
    model, provider = resolve_job_model(bridge, job)
    # Frames are consumed for delivery only and are never persisted. They used to
    # be mirrored into runtime_job_events so the browser could replay a stream it
    # could not reach directly; dashboard chat now streams straight over loopback
    # (`app/api/hermes/chat/route.ts`), `/api/hermes/chat/[jobId]` answers 410,
    # and nothing in the Hub reads that table any more. Writing them was pushing
    # every assistant token into Supabase for no reader — exactly the copy the
    # trust boundary in DEPLOYMENT_HANDOFF §2 says must not exist.
    saw_error = False
    completed_content = ""
    streamed_content: list[str] = []
    turn = begin_personal_slack_turn(bridge, job)
    # Progressive Slack replies: a placeholder in the thread grows as deltas
    # stream in. None for dashboard jobs or when the placeholder could not be
    # posted (message_ts is None then, and delivery falls back to one message).
    stream_writer = slack_stream_writer_for(turn)
    # A shared-channel mention runs the same personal agent in a public room:
    # wrap the turn so the reply stays channel-safe. input_content is unset for
    # every Slack job (only dashboard jobs carry one), so this never clobbers.
    scoped = channel_scoped_message((turn or {}).get("delivery"), str(job.get("message") or ""))
    if scoped and not job.get("input_content"):
        job["input_content"] = scoped
        room = slack_channel_label(
            os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip(),
            (turn or {}).get("delivery"),
        )
        if room:
            job["slack_channel_label"] = room
    # Outermost wrapper: the turn's own id, so a dispatched card can be routed
    # back to this thread. Wraps whatever the channel envelope produced, so a
    # channel mention carries both and a DM carries just this one.
    origin = dispatch_origin_message(
        job,
        (turn or {}).get("delivery"),
        str(job.get("input_content") or job.get("message") or ""),
    )
    if origin:
        job["input_content"] = origin
    try:
        attach_slack_files(job)
    except BaseException as error:
        # Attachments are additive: a broken file path must never cost the turn.
        print(f"job={job.get('id')} slack_files_failed type={type(error).__name__}", flush=True)
    try:
        runtime.create_session(job, model=model, provider=provider)
        idle = runtime_stream_idle()
        next_renew = time.monotonic() + RUNTIME_LEASE_RENEW_INTERVAL_SECONDS
        with runtime.stream(job, model=model, provider=provider) as response:
            # Leaving the `with` closes the socket, which is all this worker can
            # do: a runtime spinning on its own turn will keep burning CPU
            # regardless. Freeing the loop is the point.
            ticker = (turn or {}).get("status_ticker")
            for event_name, payload in frames(response, idle):
                # Renew the claim lease while the turn is genuinely active so a
                # long-running job stays ours past the 15-minute lease. Frames
                # are the heartbeat, so this runs only when the turn is making
                # progress; renewal failure is deliberately non-fatal (it only
                # narrows the restart-recovery window).
                if time.monotonic() >= next_renew:
                    next_renew = time.monotonic() + RUNTIME_LEASE_RENEW_INTERVAL_SECONDS
                    try:
                        bridge.renew_lease(job["id"])
                    except BaseException as error:
                        print(
                            f"job={job.get('id')} lease_renew_failed "
                            f"type={type(error).__name__}",
                            flush=True,
                        )
                if event_name == "error":
                    saw_error = True
                elif event_name == "assistant.completed":
                    completed_content = event_content(payload, "content")
                elif event_name == "assistant.delta":
                    delta = event_content(payload, "delta")
                    streamed_content.append(delta)
                    if stream_writer is not None:
                        stream_writer.append(delta)
                    if ticker is not None:
                        ticker.update(SLACK_STATUS_WRITING)
                elif event_name == "tool.started" and ticker is not None:
                    # The same phase narration the dashboard shows — the status
                    # line reads "Searching the web… (23s)" instead of a flat
                    # "working" while the agent is visibly doing something.
                    ticker.update(slack_tool_status(payload))
        bridge.finish(job["id"], error="Saad stopped unexpectedly." if saw_error else None)
        # Failure texts carry ⚠️ only on the Slack copy — runtime_jobs.error
        # stays a clean, grep-able sentence.
        deliver_personal_slack(
            bridge,
            job,
            "⚠️ Saad stopped unexpectedly." if saw_error else completed_content or "".join(streamed_content),
            turn=turn,
            message_ts=stream_writer.message_ts if stream_writer is not None else None,
        )
    except BaseException as error:
        message = safe_failure(error)
        try:
            # The failure is already durable in runtime_jobs.error and in the
            # journal line below; it does not need a third copy in Supabase.
            bridge.finish(job["id"], error=message)
            deliver_personal_slack(
                bridge,
                job,
                f"⚠️ {message}",
                turn=turn,
                message_ts=stream_writer.message_ts if stream_writer is not None else None,
            )
        except BaseException:
            pass
        print(f"job={job['id']} status=failed type={type(error).__name__}", flush=True)
        # The user just got a silent-then-apologetic DM; the operator should know
        # the runtime stream failed (the StreamDeadlineExceeded class of stall).
        capture_exception(error, context={"code": "stream_failed"})
        ops_notify(
            "stream_failed",
            f"runtime={str(job.get('runtime_id', ''))[:8]} type={type(error).__name__}",
        )


def process_connection_job(
    bridge: SupabaseBridge,
    runtime: HermesRuntime,
    job: dict[str, Any],
) -> None:
    try:
        result = runtime.run_connection(job)
        bridge.finish_connection(job["id"], result=result)
    except ConnectionFailure as error:
        bridge.finish_connection(job["id"], error_code=error.code)
    except BaseException as error:
        try:
            bridge.finish_connection(job["id"], error_code="connection_operation_failed")
        except BaseException:
            pass
        print(
            f"connection_job={job['id']} status=failed type={type(error).__name__} "
            f"detail={str(error)[:400]}",
            flush=True,
        )


def process_company_config_job(
    bridge: SupabaseBridge,
    applier: CompanyConfigApplier,
    brain_applier: BrainReleaseApplier,
    runtime: HermesRuntime,
    job: dict[str, Any],
) -> None:
    request = job.get("request") if isinstance(job.get("request"), dict) else {}
    is_brain_release = request.get("kind") == "brain_release"
    try:
        if is_brain_release:
            # A rollback re-materialises an earlier release, which is the same
            # write path as an apply — only the audit label differs.
            if job.get("operation") not in ("apply", "rollback"):
                raise RuntimeError("Unsupported Company Brain release operation")
            result = brain_applier.apply(bridge, runtime, job)
        else:
            if job.get("operation") != "apply":
                raise RuntimeError("Unsupported Company configuration operation")
            result = applier.apply(job, runtime)
        bridge.finish_company_config(job, result=result)
    except BaseException as error:
        error_code = (
            error.error_code if isinstance(error, BrainReleaseError) else "config_apply_failed"
        )
        try:
            bridge.finish_company_config(job, error_code=error_code)
        except BaseException:
            pass
        if is_brain_release:
            brain_applier.mark_failed(bridge, request)
        detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:320]
        print(
            f"company_config_job={job['id']} status=failed "
            f"type={type(error).__name__} detail={detail}",
            flush=True,
        )


def process_company_integration_job(
    bridge: SupabaseBridge,
    runtime: HermesRuntime,
    job: dict[str, Any],
) -> None:
    try:
        result = runtime.run_company_connection(job)
        bridge.finish_company_integration(job, result=result)
    except ConnectionFailure as error:
        bridge.finish_company_integration(job, error_code=error.code)
    except BaseException as error:
        try:
            bridge.finish_company_integration(job, error_code="connection_operation_failed")
        except BaseException:
            pass
        detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:320]
        print(
            f"company_integration_job={job['id']} status=failed "
            f"type={type(error).__name__} detail={detail}",
            flush=True,
        )


def process_provisioning_job(
    bridge: SupabaseBridge,
    provisioner: PersonalProvisioner,
    job: dict[str, Any],
) -> bool:
    try:
        setup = bridge.personal_setup(str(job["runtime_id"]))
        result = provisioner.run(job, setup)
        bridge.finish_provisioning(job, result=result)
        # The owner-visible activity ledger (Activity page): the worker is the
        # only component that observes this moment. Best-effort by contract.
        bridge.record_lifecycle_event(str(job["runtime_id"]), "runtime.provisioned")
        return True
    except BaseException as error:
        code, detail = classify_provisioning_failure(error)
        try:
            bridge.finish_provisioning(job, error_code=code, failure_detail=detail)
        except BaseException:
            pass
        bridge.record_lifecycle_event(
            str(job.get("runtime_id") or ""), "runtime.provision_failed", {"code": code}
        )
        print(
            f"provisioning_job={job['id']} status=failed code={code} "
            f"type={type(error).__name__} detail={detail}",
            flush=True,
        )
        capture_exception(error, context={"code": code})
        ops_notify(
            "provisioning_failed",
            f"runtime={str(job.get('runtime_id', ''))[:8]} {detail}",
        )
        return False


# ── startup stagger (S7, 20260807 integration review) ──────────────────────
#
# Every periodic below seeds its "next due" timer at 0.0 in its own __init__,
# because a fresh instance being immediately due is the right behavior for
# unit tests that construct one and call due()/run() straight away. Left
# alone in main(), that means ALL of them come due together on the very
# first loop iteration — before the 1s chat-job claim at the bottom of the
# loop ever runs once. With real per-container docker-exec/network timeouts
# that is roughly a 40-minute floor before the first chat job is claimed
# after every worker restart, and because every one fires at exactly t=0,
# the daily ones also stay phase-locked to "whenever the worker last
# restarted" rather than spreading across the day.
#
# The two functions below push a periodic's timer out by a small, distinct
# offset immediately after construction — production-only (tests construct
# these classes directly and never call these helpers, so existing
# "due() is true right after __init__" test expectations are untouched).


def _stagger_next_run(obj: Any, attr: str, offset_seconds: float) -> None:
    """Defer a 'clock() >= attr' style timer by offset_seconds from now,
    using the object's own clock (falls back to time.monotonic)."""
    clock = getattr(obj, "_clock", None) or time.monotonic
    setattr(obj, attr, clock() + offset_seconds)


def _stagger_elapsed(obj: Any, attr: str, interval_seconds: float, offset_seconds: float) -> None:
    """Defer a 'clock() - attr >= interval_seconds' style timer by
    offset_seconds from now, using the object's own clock."""
    clock = getattr(obj, "_monotonic", None) or getattr(obj, "_clock", None) or time.monotonic
    setattr(obj, attr, clock() - interval_seconds + offset_seconds)


def stagger_startup_periodics(
    *,
    personal_ops: PersonalOps,
    trigger_relay: TriggerFireRelay,
    personal_notifier: PersonalNotifier,
    learning_proposals: LearningProposalSync,
    personal_mirror: PersonalMirror,
    bootstrap_miner: BrainBootstrapMiner,
    model_usage: ModelUsageRollup,
    company_base: CompanyBaseRefresher,
    insights_sync: RuntimeInsightsSync,
    rand: Any = random,
) -> None:
    """Give each new periodic a deterministic, distinct initial offset —
    cheapest/fastest-interval ones first, daily ones last and jittered so
    repeated restarts don't re-lock them to the same wall-clock moment.
    Never all-zero. See the module comment above for why this exists.
    """
    _stagger_next_run(personal_ops, "_next_claim", 3.0)
    _stagger_next_run(trigger_relay, "_next_claim", 4.0)
    _stagger_elapsed(personal_notifier, "_last_pass", DELIVERY_INTERVAL_SECONDS, 6.0)
    _stagger_next_run(learning_proposals, "_next_run", 10.0)
    _stagger_next_run(personal_mirror, "_next_fast", 14.0)
    _stagger_next_run(bootstrap_miner, "_next_collect", 28.0)
    # Daily/heavy from here: base offset plus jitter so the phase does not
    # lock to "restart time" across days.
    _stagger_next_run(model_usage, "_next_run", 45.0 + rand.uniform(0.0, 60.0))
    _stagger_next_run(company_base, "_next_run", 75.0 + rand.uniform(0.0, 120.0))
    _stagger_next_run(insights_sync, "_next_run", 110.0 + rand.uniform(0.0, 120.0))


class HeavyPeriodicBudget:
    """At most one heavy periodic runs per main() loop iteration (S7,
    20260807 integration review). Staggered startup offsets (see
    stagger_startup_periodics) keep periodics from all coming due together on
    a fresh restart, but two can still land on the same tick in steady state
    — their intervals can drift into alignment, or a slow tick can leave
    several simultaneously due. Capping the block at one spend per iteration
    means the worst case is "one extra ~poll_interval tick of latency" for
    whichever periodic didn't get the slot, never "N heavy syncs serially
    block the chat-job claim later in the same iteration".
    """

    def __init__(self) -> None:
        self._spent = False

    def open(self) -> bool:
        """True iff a heavy periodic may still run this iteration."""
        return not self._spent

    def spend(self) -> None:
        self._spent = True


class _RuntimeRef:
    """A mutable runtime handle shared between the job loop and the kanban
    guardian thread.

    Provisioning/offboarding rebind ``runtime`` (fresh HermesRuntime with a new
    targets file); the guardian reads this ref each pass so it follows the
    rebind without a restart. Attribute assignment is atomic, so the guardian
    never sees a half-built runtime.
    """

    def __init__(self, runtime: "HermesRuntime") -> None:
        self.runtime = runtime


def approval_runtime_loop(bridge, runtime_ref: _RuntimeRef, runtime_id: str, stop: threading.Event) -> None:
    """One runtime's approval lane, with its own mutable auth session.

    No model turns, heavy periodic jobs or notification calls run on this lane.
    A slow/offline runtime cannot hold another owner's approvals behind it.
    """
    own = SupabaseBridge(bridge.runtime_ids)
    sync = ApprovalSync()
    while not stop.is_set():
        target = runtime_ref.runtime.targets.get(runtime_id)
        if not target or not target.container_ref:
            return
        own.runtime_ids = bridge.runtime_ids
        try:
            sync.sync_all(own, [target], notify=False)
        except Exception as error:
            print(f"approval_loop_failed runtime={runtime_id} type={type(error).__name__}", flush=True)
        if stop.wait(APPROVAL_SYNC_INTERVAL_SECONDS):
            return


def approval_guardian_loop(bridge, runtime_ref: _RuntimeRef, stop: threading.Event) -> None:
    """Follow provisioning/retirement without overlapping passes per runtime."""
    workers: dict[str, tuple[threading.Thread, threading.Event]] = {}
    try:
        while not stop.is_set():
            targets = {key for key, target in runtime_ref.runtime.targets.items() if target.container_ref}
            for runtime_id, (thread, retired) in list(workers.items()):
                if runtime_id not in targets:
                    retired.set()
                if not thread.is_alive():
                    del workers[runtime_id]
            for runtime_id in targets - workers.keys():
                retired = threading.Event()
                thread = threading.Thread(
                    target=approval_runtime_loop,
                    args=(bridge, runtime_ref, runtime_id, retired),
                    name=f"approval-{runtime_id}", daemon=True,
                )
                workers[runtime_id] = (thread, retired)
                thread.start()
                print(f"approval_sync_started runtime={runtime_id} interval_seconds={APPROVAL_SYNC_INTERVAL_SECONDS:g}", flush=True)
            stop.wait(1.0)
    finally:
        for _, retired in workers.values():
            retired.set()
        for thread, _ in workers.values():
            thread.join(timeout=1.0)


def kanban_guardian_once(
    own: "SupabaseBridge",
    runtime: "HermesRuntime",
    kanban_sync: KanbanSync,
    kanban_notifier: KanbanNotifier,
    personal_notifier: PersonalNotifier,
    routines: Any,
    light: bool = False,
) -> None:
    """One background pass: mirror the boards, then run both notification
    rails. Every step is fault-isolated — a broken runtime or RPC must never
    kill the cadence, and never escape into the caller."""
    try:
        kanban_sync.sync_all(own, runtime.targets.values(), light=light)
    except BaseException as error:
        print(f"kanban_guardian_sync_failed type={type(error).__name__}", flush=True)
    try:
        if kanban_sync.watchdog_due():
            kanban_sync.watchdog(runtime.targets.values())
    except BaseException as error:
        print(f"kanban_guardian_watchdog_failed type={type(error).__name__}", flush=True)
    # Native Swarm completes its planning root immediately. It is not a
    # finished deliverable and must not create a Hub completion notification.
    deliverable_boards = {
        runtime_id: [task for task in tasks if not kanban_sync.extras.get(runtime_id, {}).get(task.get("task_id"), {}).get("swarm_planning")]
        for runtime_id, tasks in kanban_sync.boards.items()
    }
    try:
        # Same pass, right after the mirror: a card that just reached
        # done/blocked answers its Slack thread using the unstripped board
        # KanbanSync kept in memory (the last good snapshot when sync failed).
        kanban_notifier.notify_all(own, runtime.targets.values(), deliverable_boards)
    except BaseException as error:
        print(f"kanban_guardian_notify_failed type={type(error).__name__}", flush=True)
    try:
        if personal_notifier.due():
            # The unified notification rail: enqueue events observed from the
            # Kanban mirror / run history / cron outbox, then drain pending
            # rows into top-level DMs. Everything inside run() is per-row
            # fault-isolated.
            personal_notifier.run(
                own,
                runtime.targets.values(),
                deliverable_boards,
                kanban_sync.latest_runs,
                routines.names,
            )
    except BaseException as error:
        print(f"kanban_guardian_rail_failed type={type(error).__name__}", flush=True)


def guardian_next_wait(*, busy: bool, pass_seconds: float, since_full: float) -> float:
    """Seconds to sleep after a guardian pass.

    Busy boards re-read at the busy cadence, a full pass lands every
    KANBAN_SYNC_INTERVAL_SECONDS, and — the rule that keeps the runtime doctor
    honest — the guardian never spends more than half of wall time inside the
    CLI: every read is a cold `hermes` boot (~2.5s at 100% of a core) executed
    inside the runtime container, so a pass that took 30s must be followed by
    at least 30s of quiet. Without this, three runtimes' worth of list/show
    calls ran back to back and the container looked pegged for 25 minutes
    straight (2026-09-07, doctor restart of a healthy runtime).
    """
    wait = KANBAN_SYNC_BUSY_INTERVAL_SECONDS if busy else KANBAN_SYNC_INTERVAL_SECONDS
    wait = min(wait, max(0.5, KANBAN_SYNC_INTERVAL_SECONDS - since_full))
    return max(wait, pass_seconds)


def kanban_guardian_loop(
    bridge: "SupabaseBridge",
    runtime_ref: _RuntimeRef,
    kanban_sync: KanbanSync,
    kanban_notifier: KanbanNotifier,
    personal_notifier: PersonalNotifier,
    routines: Any,
    stop: threading.Event,
) -> None:
    """Background cadence for the board mirror + every task notification.

    The job loop is single-threaded by design: a long agent turn must not be
    interrupted. But that same property starved the board and the notifiers —
    a 30-minute turn froze the Hub mirror and left blocked cards silent
    (observed 2026-08-08: mirror synced_at frozen while the worker polled an
    api_server connection, notification ledger empty for a blocked card).
    This thread owns its own Supabase session (the shared bridge mutates its
    access token, so two threads must not share one) and follows runtime
    rebinds through the ref.
    """
    own = SupabaseBridge(bridge.runtime_ids)
    last_full = 0.0
    while True:
        own.runtime_ids = bridge.runtime_ids
        # A full pass (with the per-task run sync) every 60s; in between, light
        # board re-reads at the busy cadence whenever something is moving so a
        # finished card reaches the Hub in seconds, not a minute.
        now = time.monotonic()
        full = now - last_full >= KANBAN_SYNC_INTERVAL_SECONDS
        if full:
            last_full = now
        kanban_guardian_once(
            own,
            runtime_ref.runtime,
            kanban_sync,
            kanban_notifier,
            personal_notifier,
            routines,
            light=not full,
        )
        finished = time.monotonic()
        wait = guardian_next_wait(
            busy=kanban_sync.busy(),
            pass_seconds=finished - now,
            since_full=finished - last_full,
        )
        if stop.wait(wait):
            break


def capability_recovery_environment_ready():
    # The supported release path stops this service during runtime convergence
    # and image rolls. Do not start new tasks into containers being restarted.
    try:
        return subprocess.run(["systemctl", "is-active", "--quiet", "hermes-runtime-reconciler.service"],
            capture_output=True, check=False, timeout=3).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def capability_recovery_loop(bridge, runtime_ref, kanban_sync, stop):
    """Independent from board/notification cadence: provider probes may be slow."""
    own = SupabaseBridge(bridge.runtime_ids)
    while not stop.wait(30):
        try:
            if not capability_recovery_environment_ready():
                continue
            own.runtime_ids = bridge.runtime_ids
            kanban_sync.recover_capabilities(own, runtime_ref.runtime.targets.values())
        except Exception as error:
            print(f"task_recovery_loop_failed type={type(error).__name__}", flush=True)


def task_op_loop(
    bridge: "SupabaseBridge",
    runtime_ref: _RuntimeRef,
    task_op_runner: TaskOpRunner,
    kanban_sync: KanbanSync,
    kanban_notifier: KanbanNotifier,
    personal_notifier: PersonalNotifier,
    routines: Any,
    stop: threading.Event,
) -> None:
    """Background claimer for dashboard task ops.

    The job loop is single-threaded, and a long agent turn starved it: an
    unblock/archive/comment op could sit queued for the whole turn (observed
    2026-08-08: the user's Archive never ran because the main loop was busy).
    This thread owns the op queue with its own Supabase session; the atomic
    claim guard means it can never double-process an op the main loop claimed.
    After each op it nudges the board mirror immediately.
    """
    own = SupabaseBridge(bridge.runtime_ids)
    while not stop.wait(TASK_OP_POLL_SECONDS):
        own.runtime_ids = bridge.runtime_ids
        op = own.claim_task_op()
        if op is None:
            continue
        try:
            process_task_op(own, runtime_ref.runtime, task_op_runner, op)
            # The op is the user's direct hand on the board: refresh the mirror
            # right away (the guardian keeps the steady cadence regardless).
            kanban_guardian_once(
                own,
                runtime_ref.runtime,
                kanban_sync,
                kanban_notifier,
                personal_notifier,
                routines,
            )
        except BaseException as error:  # noqa: BLE001 - a bad op must not kill the queue
            print(f"task_op_loop_failed type={type(error).__name__}", flush=True)


class BridgeError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def _first_query(query: dict[str, list[str]], key: str) -> str | None:
    values = query.get(key)
    return values[0] if values else None


class KanbanBridge:
    """Read-only loopback bridge: the Hub reads boards and card detail live
    from the containers, nothing task-shaped mirrors to Supabase anymore
    (2026-08-08 decision — content stays in the user's container, Supabase
    only orchestrates ops). The Hub RLS-checks the caller before asking for a
    runtime, then calls us on 127.0.0.1 with a shared bearer token."""

    def __init__(
        self,
        runtime_ref: _RuntimeRef,
        token: str,
        sync: KanbanSync,
        supabase: "SupabaseBridge | None" = None,
        routines: "RoutinesSync | None" = None,
    ) -> None:
        self.runtime_ref = runtime_ref
        self.token = token
        self.sync = sync
        # POST /v1/presence writes agent_presence_snapshots through the same
        # service account the worker already holds; None (tests, health-only
        # setups) makes presence a clean 503 instead of a crash.
        self.supabase = supabase
        # /v1/routines rides the same RoutinesSync the guardian mirror uses,
        # so the office reads the container's real scheduler store; None
        # (tests, health-only setups) makes routines a clean 503.
        self.routines = routines
        # Card detail is expensive (a ~2s CLI boot per docker exec); cache it
        # briefly so drawer polls don't hammer the container's SQLite.
        self._detail_cache: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
        self._last_refresh: dict[str, float] = {}
        # Last (status, summary) successfully reported per (runtime, agent):
        # the adapter fires on every chat turn, and an unchanged status must
        # not become a Supabase write per message.
        self._presence_last: dict[tuple[str, str], tuple[str, str]] = {}
        # POST /v1/task reuses the dashboard op runner's docker-exec envelope
        # (uid 10000, HERMES_HOME, `--` sentinel) so both write paths stay
        # byte-identical in how they talk to the CLI.
        self._ops = TaskOpRunner(board=self.sync.board_scope.name)
        self._board_bridges: dict[tuple[str, str], KanbanBridge] = {}
        self._board_catalogs: dict[str, tuple[float, dict[str, Any]]] = {}
        self._scope_lock = threading.Lock()
        self._refresh_locks: dict[str, Any] = {}
        self._approval_sessions: dict[str, SupabaseBridge] = {}
        self._approval_sync = ApprovalSync()

    def sync_approval(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict) or set(payload) != {"runtime_id", "proposal_ref"}:
            raise BridgeError(400, "invalid approval sync request")
        if not all(isinstance(payload.get(key), str) for key in ("runtime_id", "proposal_ref")):
            raise BridgeError(400, "invalid approval sync request")
        runtime_id = self._runtime_id(payload["runtime_id"])
        ref = payload["proposal_ref"]
        if not _UUID_RE.fullmatch(ref):
            raise BridgeError(400, "invalid proposal reference")
        target = self._target(runtime_id)
        if self.supabase is None:
            raise BridgeError(503, "approval bridge unavailable")
        # One session per runtime, protected by the same lock as recovery/file
        # synchronization; never share the main worker's mutable auth session.
        with _approval_lock(runtime_id):
            own = self._approval_sessions.get(runtime_id)
            if own is None:
                own = SupabaseBridge(self.supabase.runtime_ids)
                self._approval_sessions[runtime_id] = own
            own.runtime_ids = self.supabase.runtime_ids
            approval_id = self._approval_sync.sync_one(own, target, ref)
        return {"runtimeId": runtime_id, "proposalRef": ref, "approvalId": approval_id, "synced": True}

    def list_boards(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        target = self._target(runtime_id)
        cached = self._board_catalogs.get(runtime_id)
        if cached and time.monotonic() - cached[0] < 30:
            return cached[1]
        completed = self._ops._exec(target, ["boards", "list", "--json"])
        if completed.returncode != 0:
            raise BridgeError(502, "boards unavailable")
        try:
            rows = json.loads(completed.stdout)
            if not isinstance(rows, list): raise ValueError()
            boards = [{"slug": BoardScope(row["slug"]).name,
                       "name": str(row.get("name") or row["slug"])[:200]}
                      for row in rows if isinstance(row, dict) and not row.get("archived")]
        except (ValueError, KeyError, TypeError) as error:
            raise BridgeError(502, "invalid board catalog") from error
        result = {"boards": boards[:128]}
        self._board_catalogs[runtime_id] = (time.monotonic(), result)
        return result

    def for_board(self, runtime_id: str, name: Any = "default") -> "KanbanBridge":
        try:
            scope = BoardScope(name)
        except ValueError as error:
            raise BridgeError(400, "invalid board") from error
        self._target(runtime_id)
        if scope.name == self.sync.board_scope.name:
            return self
        catalog = self.list_boards({"runtime_id": [runtime_id]})
        if scope.name not in {row["slug"] for row in catalog["boards"]}:
            raise BridgeError(404, "board not found")
        key = (runtime_id, scope.name)
        with self._scope_lock:
            if key not in self._board_bridges:
                if len(self._board_bridges) >= 128:
                    raise BridgeError(503, "board cache capacity reached")
                self._board_bridges[key] = KanbanBridge(
                    self.runtime_ref, self.token, KanbanSync(board=scope.name),
                    supabase=self.supabase, routines=self.routines)
            return self._board_bridges[key]

    def _target(self, runtime_id: str) -> "RuntimeTarget":
        target = self.runtime_ref.runtime.targets.get(runtime_id)
        if target is None or not getattr(target, "container_ref", None):
            raise BridgeError(404, "unknown runtime")
        return target

    @staticmethod
    def _runtime_id(value: str | None) -> str:
        if not value or not re.fullmatch(
            r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", value
        ):
            raise BridgeError(400, "invalid runtime id")
        return value

    @staticmethod
    def _task_id(value: str | None) -> str:
        if not value or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value or ""):
            raise BridgeError(400, "invalid task id")
        return str(value)

    @staticmethod
    def _epoch_iso(value: Any) -> str | None:
        if isinstance(value, bool) or not isinstance(value, (int, str)):
            return None
        try:
            return KanbanSync._epoch_to_iso(int(value))
        except (TypeError, ValueError):
            return None

    def board(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        # Serve the guardian's in-memory snapshot (refreshed every 60s and
        # immediately after each op). No CLI fallback: a missing snapshot means
        # "not synced yet" and the next poll (seconds later) has it — a 2.3s
        # cold CLI boot per request is exactly what made the board slow, and
        # pile-ups made the CLI busy-loop.
        rows = self.sync.boards.get(runtime_id)
        if rows is None:
            return {"board": self.sync.board_scope.name, "syncedAt": None, "version": self.sync.versions.get(runtime_id, 0), "tasks": []}
        synced_at = self.sync.snapshot_times.get(runtime_id)
        summaries = self.sync.latest_summaries.get(runtime_id, {})
        extras = self.sync.extras.get(runtime_id, {})
        # Dependency edges ride on each row so the board can render "waiting
        # on" and subtask clusters without a per-card detail read.
        parents_of: dict[str, list[str]] = {}
        children_of: dict[str, list[str]] = {}
        for parent_id, child_id in self.sync.links.get(runtime_id, []):
            parents_of.setdefault(child_id, []).append(parent_id)
            children_of.setdefault(parent_id, []).append(child_id)
        tasks = []
        for row in rows:
            extra = extras.get(row["task_id"], {})
            tasks.append({
                "consecutiveFailures": extra.get("consecutive_failures", 0),
                "lastFailureError": extra.get("last_failure_error"),
                "lastHeartbeatAt": extra.get("last_heartbeat_at"),
                "blockKind": extra.get("block_kind") if row["status"] in {"blocked", "triage"} else None,
                "blockReason": extra.get("block_reason") if row["status"] in {"blocked", "triage"} else None,
                "id": row["task_id"],
                "runtimeId": runtime_id,
                "board": self.sync.board_scope.name,
                "title": row["title"],
                "status": row["status"],
                "nativeStatus": row.get("native_status", row["status"]),
                "assignee": row.get("assignee"),
                "priority": row.get("priority", 0),
                "result": row.get("result"),
                "sessionId": row.get("session_id"),
                "createdAt": row.get("task_created_at"),
                "startedAt": row.get("started_at"),
                "completedAt": row.get("completed_at"),
                "syncedAt": synced_at,
                "latestSummary": summaries.get(row["task_id"]),
                "swarmPlanning": extra.get("swarm_planning") is True,
                "attachments": row.get("attachments") or [],
                "parents": parents_of.get(row["task_id"], []),
                "children": children_of.get(row["task_id"], []),
            })
        return {"board": self.sync.board_scope.name, "syncedAt": synced_at, "version": self.sync.versions.get(runtime_id, 0), "tasks": tasks}

    def changes(self, query: dict[str, list[str]]) -> dict[str, Any]:
        """Long-poll: answer as soon as the runtime's board version passes
        `since`, or after `timeout` seconds with the current version. The Hub
        turns this into a server-sent event stream for the browser."""
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        self._target(runtime_id)
        try:
            since = int(_first_query(query, "since") or "0")
        except ValueError:
            raise BridgeError(400, "invalid since") from None
        try:
            timeout = float(_first_query(query, "timeout") or KANBAN_CHANGES_MAX_WAIT_SECONDS)
        except ValueError:
            raise BridgeError(400, "invalid timeout") from None
        timeout = max(0.0, min(timeout, KANBAN_CHANGES_MAX_WAIT_SECONDS))
        version = self.sync.wait_for_change(runtime_id, since, timeout)
        return {"board": self.sync.board_scope.name, "version": version, "changed": version > since}

    def task(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        task_id = self._task_id(_first_query(query, "task_id"))
        target = self._target(runtime_id)
        key = (runtime_id, task_id)
        cached = self._detail_cache.get(key)
        now = time.monotonic()
        if cached and now - cached[0] < 8.0:
            return cached[1]
        detail = self.sync.read_task_detail(target, task_id)
        if detail is None:
            raise BridgeError(404, "task not found")
        extra = self.sync.extras.get(runtime_id, {}).get(task_id, {})
        payload = {
            "board": self.sync.board_scope.name,
            "runtimeId": runtime_id,
            "taskId": task_id,
            "body": extra.get("body"),
            "nativeStatus": detail.get("native_status"),
            "blockKind": detail.get("block_kind"),
            "blockReason": detail.get("block_reason"),
            "logTail": detail.get("log_tail"),
            "runs": [{
                "runRef": run["run_ref"],
                "profile": run.get("profile"),
                "status": run["status"],
                "outcome": run["outcome"],
                "error": run["error"],
                "summary": run["summary"],
                "metadata": run.get("metadata"),
                "startedAt": self._epoch_iso(run.get("started_at")),
                "finishedAt": self._epoch_iso(run.get("finished_at")),
            } for run in detail["runs"]],
            "comments": [{
                "author": comment["author"],
                "body": comment["body"],
                "createdAt": comment["created_at"],
            } for comment in detail["comments"]],
            "events": [{
                "kind": event["kind"],
                "payload": event.get("payload"),
                "runId": event.get("run_id"),
                "createdAt": event.get("created_at"),
            } for event in detail["events"]],
            "parents": detail.get("parents") or [],
            "children": detail.get("children") or [],
        }
        self._detail_cache[key] = (now, payload)
        return payload

    def assignees(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        target = self._target(runtime_id)
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.sync.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    "--env", f"HERMES_KANBAN_BOARD={self.sync.board_scope.name}",
                    "--env", f"HERMES_KANBAN_DB={self.sync.board_scope.database_path}",
                    target.container_ref,
                    "hermes", "kanban", *self.sync.board_scope.cli_args, "assignees", "--json",
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
        if completed.returncode != 0:
            raise BridgeError(502, "assignees unreadable")
        try:
            payload = json.loads(completed.stdout or "[]")
        except json.JSONDecodeError as error:
            raise BridgeError(502, "assignees unreadable") from error
        if not isinstance(payload, list):
            raise BridgeError(502, "assignees unreadable")
        assignees = []
        for entry in payload:
            if not isinstance(entry, dict):
                continue
            name = entry.get("name")
            if not isinstance(name, str) or not name.strip():
                continue
            name = name.strip()[:128]
            counts = entry.get("counts")
            role = entry.get("role")
            assignees.append({
                "runtimeId": runtime_id,
                # Assignee names are container profile names, so a conforming
                # name doubles as the stable office agent id (session ids and
                # desk keys share the profile alphabet). A name outside that
                # shape still lists for the pickers but seeds no desk.
                "id": name if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", name) else None,
                "name": name,
                "role": role.strip()[:128] if isinstance(role, str) and role.strip() else None,
                "counts": counts if isinstance(counts, dict) else {},
            })
        return {"assignees": assignees}

    # ---- POST /v1/presence: office activity → hub Agents tab ---------------
    # The office adapter reports chat run transitions (working/idle/meeting/
    # error); they land in agent_presence_snapshots via the
    # upsert_runtime_agent_presence RPC so the hub Agents tab shows live
    # status. The office vocabulary maps onto the snapshot statuses the table
    # enforces; an agent with no hub definition simply reports matched=false.

    PRESENCE_STATUS_MAP = {
        "working": "working",
        "idle": "ready",
        "meeting": "waiting",
        "error": "needs_you",
    }

    def report_presence(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise BridgeError(400, "invalid request body")
        runtime_value = payload.get("runtime_id")
        runtime_id = self._runtime_id(
            runtime_value if isinstance(runtime_value, str) else None
        )
        self._target(runtime_id)
        agent_value = payload.get("agent_id") or payload.get("name")
        agent_id = agent_value.strip() if isinstance(agent_value, str) else ""
        # Same shape assignees() stamps as a seedable office id: presence for
        # anything else has no desk to light up and no registry row to match.
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", agent_id):
            raise BridgeError(400, "invalid agent id")
        status = payload.get("status")
        if not isinstance(status, str) or status not in self.PRESENCE_STATUS_MAP:
            raise BridgeError(400, "invalid status")
        summary = self._payload_text(payload, "summary", 500) or ""
        key = (runtime_id, agent_id)
        entry = (status, summary)
        if self._presence_last.get(key) == entry:
            return {"ok": True, "changed": False}
        if self.supabase is None:
            raise BridgeError(503, "presence not configured")
        try:
            result = self.supabase.rest(
                "rpc/upsert_runtime_agent_presence",
                method="POST",
                payload={
                    "target_runtime_id": runtime_id,
                    "target_agent": agent_id,
                    "target_status": self.PRESENCE_STATUS_MAP[status],
                    "target_summary": summary,
                },
            )
        except Exception as error:  # noqa: BLE001 - a Supabase hiccup is a 502, not a stack
            print(
                f"presence_upsert_failed runtime={runtime_id} agent={agent_id} "
                f"type={type(error).__name__}",
                flush=True,
            )
            raise BridgeError(502, "presence upsert failed") from error
        self._presence_last[key] = entry
        matched = isinstance(result, dict) and result.get("matched") is True
        return {"ok": True, "changed": True, "matched": matched}

    # ---- POST /v1/task: direct task mutations ------------------------------
    # The Supabase op queue (enqueue -> claim -> CLI) stays for the dashboard;
    # the office board needs the write to answer in-request, so these run the
    # same `hermes kanban` CLI synchronously and hand the affected card back.

    MUTATION_OPS = ("create", "update", "move", "delete", "comment")
    MOVE_TARGETS = ("ready", "blocked", "scheduled", "done")
    BLOCK_KINDS = ("capability", "dependency", "needs_input", "transient")

    @staticmethod
    def _payload_text(
        payload: dict[str, Any], key: str, limit: int, required: bool = False
    ) -> str | None:
        value = payload.get(key)
        if value is None or (isinstance(value, str) and not value.strip()):
            if required:
                raise BridgeError(400, f"missing {key}")
            return None
        if not isinstance(value, str):
            raise BridgeError(400, f"invalid {key}")
        return value.strip()[:limit]

    def _task_snapshot(self, runtime_id: str, row: Any, board: str = "default") -> dict[str, Any] | None:
        """A CLI task row (`create --json` echo / `show --json` task) in the
        same camelCase shape /v1/board serves."""
        normalized = KanbanSync._normalize(row)
        if normalized is None:
            return None
        return {
            "id": normalized["task_id"],
            "runtimeId": runtime_id,
            "board": board,
            "title": normalized["title"],
            "status": normalized["status"],
            "nativeStatus": normalized.get("native_status", normalized["status"]),
            "assignee": normalized["assignee"],
            "priority": normalized["priority"],
            "result": normalized["result"],
            "sessionId": normalized["session_id"],
            "createdAt": normalized["task_created_at"],
            "startedAt": normalized["started_at"],
            "completedAt": normalized["completed_at"],
        }

    def _run_kanban(
        self, target: "RuntimeTarget", args: list[str], tolerate: tuple[str, ...] = ()
    ) -> Any:
        completed = self._ops._exec(target, args)
        if completed.returncode != 0 and not any(
            marker in (completed.stderr or "") for marker in tolerate
        ):
            raise BridgeError(502, TaskOpRunner._stderr_tail(completed))
        return completed

    def _refresh_board(self, target: "RuntimeTarget", runtime_id: str) -> None:
        """Best-effort: the guardian refreshes on its own cadence; this makes
        the poll right after a mutation show the new truth immediately."""
        try:
            rows = self.sync.read_board(target)
        except Exception:  # noqa: BLE001 - freshness must never fail the write
            return
        if rows is not None:
            self.sync.boards[runtime_id] = rows
            self.sync.snapshot_times[runtime_id] = iso(datetime.now(UTC))
            self.sync.bump(runtime_id)

    # A Hub-initiated re-read is one CLI boot plus two SQLite queries; keep a
    # runtime from being asked more often than the busy cadence would anyway.
    REFRESH_MIN_INTERVAL_SECONDS = 3.0

    def refresh_board(self, payload: Any) -> dict[str, Any]:
        """Read one scope coherently; concurrent cold readers share the result."""
        if not isinstance(payload, dict):
            raise BridgeError(400, "invalid request body")
        runtime_value = payload.get("runtime_id")
        runtime_id = self._runtime_id(runtime_value if isinstance(runtime_value, str) else None)
        target = self._target(runtime_id)
        with self._scope_lock:
            lock = self._refresh_locks.setdefault(runtime_id, threading.Lock())
        with lock:
            now = time.monotonic()
            last = self._last_refresh.get(runtime_id, 0.0)
            if runtime_id in self.sync.boards and now - last < self.REFRESH_MIN_INTERVAL_SECONDS:
                return {"board": self.sync.board_scope.name, "version": self.sync.versions.get(runtime_id, 0), "refreshed": False}
            try:
                rows = self.sync.read_board(target)
                if rows is None:
                    raise BridgeError(502, "board unavailable")
                self.sync._attach_attachments(target, rows)
                edges = self.sync.read_links(target)
                extras = self.sync.read_task_extras(target)
                if edges is None or extras is None:
                    raise BridgeError(502, "board details unavailable")
            except Exception as error:
                raise BridgeError(502, "board re-read failed") from error
            changed = (rows != self.sync.boards.get(runtime_id)
                       or edges != self.sync.links.get(runtime_id)
                       or extras != self.sync.extras.get(runtime_id))
            self.sync.boards[runtime_id] = rows
            self.sync.links[runtime_id] = edges
            self.sync.extras[runtime_id] = extras
            self.sync.snapshot_times[runtime_id] = iso(datetime.now(UTC))
            self._last_refresh[runtime_id] = time.monotonic()
            version = self.sync.bump(runtime_id) if changed else self.sync.versions.get(runtime_id, 0)
            return {"board": self.sync.board_scope.name, "version": version, "refreshed": True}

    def authorize_execution_profiles(self, target: "RuntimeTarget", profiles: list[str]) -> None:
        """Worker-token callers may dispatch only the current registered roster."""
        if self.supabase is None:
            raise BridgeError(503, "execution authorization unavailable")
        try:
            allowed = set(RoutinesSync(self.supabase).registered_profiles(target))
            requested = {ProfileScope(profile).name for profile in profiles}
        except Exception:
            raise BridgeError(503, "execution authorization unavailable") from None
        if not requested or not requested.issubset(allowed):
            raise BridgeError(403, "profile execution is not authorized")

    def _authorize_task_mutation(self, target: "RuntimeTarget", payload: dict[str, Any], task_id: str | None = None) -> None:
        operation = {"op": "create" if payload.get("op") == "create" else "reassign",
                     "target_task_id": task_id,
                     "assignee": payload.get("assignee") if payload.get("op") in {"create", "update"} else None}
        try:
            profiles = self._ops.execution_profiles(target, operation)
        except Exception:
            raise BridgeError(503, "native task authorization state unavailable") from None
        self.authorize_execution_profiles(target, profiles)
        if payload.get("op") == "create" or (payload.get("op") == "move" and payload.get("status") in {"ready", "running", "todo"}) or (payload.get("op") == "update" and payload.get("assignee")):
            try:
                self._ops.preflight_profiles(target, operation, profiles)
            except RuntimeError as error:
                raise BridgeError(409, str(error)) from None

    def mutate_task(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise BridgeError(400, "invalid request body")
        runtime_value = payload.get("runtime_id")
        runtime_id = self._runtime_id(
            runtime_value if isinstance(runtime_value, str) else None
        )
        target = self._target(runtime_id)
        op = payload.get("op")
        if op not in self.MUTATION_OPS:
            raise BridgeError(400, "unknown op")
        if op == "create":
            self._authorize_task_mutation(target, payload)
            return self._create_task(target, runtime_id, payload)
        task_value = payload.get("task_id")
        task_id = self._task_id(task_value if isinstance(task_value, str) else None)
        self._authorize_task_mutation(target, payload, task_id)
        if op == "update":
            self._update_task(target, task_id, payload)
        elif op == "move":
            self._move_task(target, task_id, payload)
        elif op == "comment":
            self._comment_task(target, task_id, payload)
        else:
            self._delete_task(target, task_id)
        self._detail_cache.pop((runtime_id, task_id), None)
        if op == "comment":
            # A comment changes the card detail (cache popped above), never
            # the board row — skip the board refresh and read-back execs.
            return {"ok": True}
        self._refresh_board(target, runtime_id)
        if op == "delete":
            return {"ok": True}
        row = self.sync.read_task_row(target, task_id)
        return {"ok": True, "task": self._task_snapshot(runtime_id, row, self.sync.board_scope.name)}

    def _create_task(
        self, target: "RuntimeTarget", runtime_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        title = self._payload_text(payload, "title", 500, required=True)
        args = ["create"]
        body = self._payload_text(payload, "body", 8000)
        if body:
            args += ["--body", body]
        assignee = self._payload_text(payload, "assignee", 128)
        if assignee:
            args += ["--assignee", assignee]
        priority = payload.get("priority")
        if priority is not None:
            if isinstance(priority, bool) or not isinstance(priority, int) or priority < 0:
                raise BridgeError(400, "invalid priority")
            if priority > 0:
                args += ["--priority", str(priority)]
        if payload.get("triage") is True:
            args += ["--triage"]
        parent_value = payload.get("parent_task_id")
        if parent_value is not None:
            args += ["--parent", self._task_id(parent_value if isinstance(parent_value, str) else None)]
        idempotency_key = self._payload_text(payload, "idempotency_key", 128)
        if idempotency_key:
            args += ["--idempotency-key", idempotency_key]
        args += ["--created-by", "office", "--json", "--", title]
        completed = self._run_kanban(target, args)
        try:
            row = json.loads(completed.stdout or "")
        except json.JSONDecodeError:
            row = None
        task = self._task_snapshot(runtime_id, row, self.sync.board_scope.name)
        if task is None:
            raise BridgeError(502, "create returned no task")
        self._refresh_board(target, runtime_id)
        return {"ok": True, "task": task}

    def _update_task(
        self, target: "RuntimeTarget", task_id: str, payload: dict[str, Any]
    ) -> None:
        # The kanban CLI has no title/body/priority edit for live cards
        # (`edit` only backfills results on completed ones) — assignee is the
        # one field with real CLI support. Reject the rest instead of faking.
        for key in ("title", "body", "priority"):
            if payload.get(key) is not None:
                raise BridgeError(400, f"unsupported update field: {key}")
        assignee = self._payload_text(payload, "assignee", 128, required=True)
        self._run_kanban(target, ["assign", "--", task_id, assignee])

    def _comment_task(
        self, target: "RuntimeTarget", task_id: str, payload: dict[str, Any]
    ) -> None:
        # Same CLI verb the dashboard op queue rides (`kanban comment`); the
        # author distinguishes office writes in the card's comment feed.
        body = self._payload_text(payload, "body", 8000, required=True)
        self._run_kanban(target, ["comment", "--author", "office", "--", task_id, body])

    def _move_task(
        self, target: "RuntimeTarget", task_id: str, payload: dict[str, Any]
    ) -> None:
        to = payload.get("to")
        if to not in self.MOVE_TARGETS:
            raise BridgeError(400, "invalid move target")
        note = self._payload_text(payload, "note", 2000)
        if to == "blocked":
            kind = payload.get("block_kind") or "needs_input"
            if kind not in self.BLOCK_KINDS:
                raise BridgeError(400, "invalid block_kind")
            self._run_kanban(
                target,
                ["block", "--kind", str(kind), "--", task_id, note or "Blocked from the office board."],
            )
            return
        if to == "scheduled":
            args = ["schedule", "--", task_id]
            if note:
                args.append(note)
            self._run_kanban(target, args)
            return
        if to == "done":
            args = ["complete"]
            if note:
                args += ["--result", note]
            self._run_kanban(target, args + ["--", task_id])
            return
        # to == "ready": unblock a blocked/scheduled card; a todo card answers
        # "not blocked/scheduled", so fall through to the promote recovery path.
        unblock = ["unblock"]
        if note:
            unblock += ["--reason", note]
        completed = self._ops._exec(target, unblock + ["--", task_id])
        if completed.returncode == 0:
            return
        if "not blocked/scheduled" not in (completed.stderr or ""):
            raise BridgeError(502, TaskOpRunner._stderr_tail(completed))
        promote = ["promote", "--", task_id]
        if note:
            promote.append(note)
        self._run_kanban(target, promote)

    def _delete_task(self, target: "RuntimeTarget", task_id: str) -> None:
        # Never leave a worker behind its card (2026-08-08 orphan incident).
        self._ops._stop_worker(target, task_id)
        # Purge only works on archived cards; tolerate one that already is
        # ("cannot archive" is the CLI's word for archived/terminal states —
        # a genuinely unknown id still fails the purge below).
        self._run_kanban(target, ["archive", "--", task_id], tolerate=("cannot archive",))
        self._run_kanban(target, ["archive", "--rm", task_id])

    # ---- /v1/routines: office playbooks ride the real cron scheduler --------
    # GET serves a live read of the container's scheduler store (the same
    # jobs.json RoutinesSync mirrors into runtime_agent_routines). POST maps
    # each op onto machinery that actually exists in the pinned image:
    #   patch {enabled} -> `hermes cron pause|resume <id>` (CLI-contract pinned)
    #   add / remove / run -> 501. The pinned image has no create/delete/run
    #     path this worker can drive: the cron HTTP API is 404 under
    #     `gateway run` (see cron_output_collector.py), no such CLI verbs are
    #     verified by upstream_contract.py, and writing jobs.json behind the
    #     running scheduler's back would be exactly the fake this replaces.
    # The `ops` descriptor in the GET response is the adapter's source of
    # truth for which ops are real, so a future runtime that gains them needs
    # a worker change only, not a lockstep adapter release.

    ROUTINE_OPS = ("add", "remove", "patch", "run")
    ROUTINE_ID_PATTERN = r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}"

    @staticmethod
    def _routine_payload(row: dict[str, Any]) -> dict[str, Any]:
        """A normalized RoutinesSync row in the camelCase shape /v1/board set."""
        return {
            "id": row["routine_id"],
            "profile": row.get("profile", "default"),
            "name": row["name"],
            "scheduleKind": row["schedule_kind"],
            "scheduleDisplay": row["schedule_display"],
            "enabled": row["enabled"],
            "deliveryTarget": row.get("delivery_target"),
            "nextRunAt": row.get("next_run_at"),
            "lastRunAt": row.get("last_run_at"),
            "lastRunOk": row.get("last_run_ok"),
        }

    def _routines_sync(self) -> "RoutinesSync":
        if self.routines is None:
            raise BridgeError(503, "routines not configured")
        return self.routines

    def _collect_routines(self, target: "RuntimeTarget") -> list[dict[str, Any]]:
        try:
            # A live read drives user actions. A malformed store must not look
            # like an empty scheduler; the mirror keeps its tolerant parser.
            return self._routines_sync().collect(target, strict=True)
        except BridgeError:
            raise
        except Exception as error:  # noqa: BLE001 - a broken store is a 502, not a stack
            print(
                f"routines_bridge_read_failed runtime={target.runtime_id[:8]} "
                f"type={type(error).__name__}",
                flush=True,
            )
            raise BridgeError(502, "routines unreadable") from error

    def _cron_target(self, runtime_id: str, profile: Any = "default") -> "RuntimeTarget":
        try:
            scope = ProfileScope(profile)
        except ValueError as error:
            raise BridgeError(400, "invalid profile") from error
        target = self._target(runtime_id)
        if scope.name != "default":
            try:
                registered = self._routines_sync().registered_profiles(target)
            except Exception as error:
                raise BridgeError(503, "profile registry unavailable") from error
            if scope.name not in registered:
                raise BridgeError(403, "profile is not an active registered agent")
        return RoutinesSync.scoped_target(target, scope.name)

    def execution_history(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        profile = _first_query(query, "profile") or "default"
        target = self._cron_target(runtime_id, profile)
        kind = _first_query(query, "kind") or "cron"
        board = _first_query(query, "board") or "default"
        if kind == "kanban":
            self.for_board(runtime_id, board)
        try:
            command = execution_command(kind, profile, board, _first_query(query, "job_id") or "")
        except ValueError as error:
            raise BridgeError(400, "Invalid execution source") from error
        completed = subprocess.run(
            [self._ops.docker_bin, "exec", "--user", "10000:10000", target.container_ref, *command],
            capture_output=True, text=True, check=False, timeout=15,
        )
        if completed.returncode != 0 or len(completed.stdout or "") > 1024 * 1024:
            raise BridgeError(502, "Native execution history unavailable")
        data = json.loads(completed.stdout)
        if not isinstance(data, dict) or not isinstance(data.get("runs"), list):
            raise BridgeError(502, "Invalid native execution history")
        return {**data, "runtimeId": runtime_id, "profile": profile, "board": board, "kind": kind}

    # What the pinned image (v0.21, 29112be) can actually do: `hermes cron
    # create <schedule> [prompt] --name --deliver`, `cron edit <id> --name/
    # --schedule/--prompt`, `cron run <id>`, `cron remove <id>`, plus the
    # pause/resume pair the enabled patch already rode. The descriptor is the
    # adapter's and the hub's source of truth for which buttons are real.
    ROUTINE_OPS_DESCRIPTOR = {
        "add": True,
        "remove": True,
        "patch": ["enabled", "name", "schedule", "prompt"],
        "run": True,
    }
    ROUTINE_SCHEDULE_PATTERN = r"[A-Za-z0-9*][A-Za-z0-9 */,:\-]{0,63}"
    ROUTINE_NAME_MAX = 120
    ROUTINE_PROMPT_MAX = 4000

    def _cron_cli(
        self, target: "RuntimeTarget", *args: str, timeout: int = 45
    ) -> subprocess.CompletedProcess[str]:
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.sync.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", f"HERMES_HOME={ProfileScope(getattr(target, 'cron_profile', 'default')).home}",
                    target.container_ref,
                    "hermes", "cron", *args,
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
        if completed.returncode != 0:
            raise BridgeError(502, TaskOpRunner._stderr_tail(completed))
        return completed

    def _routine_id(self, payload: dict[str, Any]) -> str:
        routine_value = payload.get("routine_id")
        routine_id = routine_value if isinstance(routine_value, str) else ""
        if not re.fullmatch(self.ROUTINE_ID_PATTERN, routine_id):
            raise BridgeError(400, "invalid routine id")
        return routine_id

    def _routine_schedule(self, payload: dict[str, Any], *, required: bool) -> str | None:
        schedule = self._payload_text(payload, "schedule", 64, required=required)
        if schedule is not None and not re.fullmatch(self.ROUTINE_SCHEDULE_PATTERN, schedule):
            raise BridgeError(400, "invalid schedule")
        return schedule

    def _add_routine(
        self, target: "RuntimeTarget", runtime_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        schedule = self._routine_schedule(payload, required=True)
        prompt = self._payload_text(payload, "prompt", self.ROUTINE_PROMPT_MAX)
        name = self._payload_text(payload, "name", self.ROUTINE_NAME_MAX)
        deliver = self._payload_text(payload, "deliver", 64)
        before = {row["routine_id"] for row in self._collect_routines(target)}
        args: list[str] = ["create", str(schedule)]
        if prompt:
            args.append(prompt)
        if name:
            args += ["--name", name]
        if deliver:
            args += ["--deliver", deliver]
        self._cron_cli(target, *args)
        # The CLI's stdout is a human line; the store is the truth. The new job
        # is the one id that was not there before (a name match breaks a tie).
        rows = self._collect_routines(target)
        fresh = [row for row in rows if row["routine_id"] not in before]
        row = fresh[0] if len(fresh) == 1 else None
        if row is None:
            raise BridgeError(502, "create returned no routine")
        return {"ok": True, "routine": self._routine_payload(row)}

    def _remove_routine(self, target: "RuntimeTarget", payload: dict[str, Any]) -> dict[str, Any]:
        routine_id = self._routine_id(payload)
        if not any(r["routine_id"] == routine_id for r in self._collect_routines(target)):
            raise BridgeError(404, "routine not found")
        self._cron_cli(target, "remove", routine_id)
        if any(r["routine_id"] == routine_id for r in self._collect_routines(target)):
            raise BridgeError(502, "schedule removal could not be confirmed")
        return {"ok": True, "removed": True}

    def _run_routine(self, target: "RuntimeTarget", payload: dict[str, Any]) -> dict[str, Any]:
        routine_id = self._routine_id(payload)
        rows = self._collect_routines(target)
        row = next((r for r in rows if r["routine_id"] == routine_id), None)
        if row is None:
            raise BridgeError(404, "routine not found")
        # "Run on the next scheduler tick" — the scheduler picks it up within
        # its own interval; the caller sees the outcome through the run history.
        self._cron_cli(target, "run", routine_id)
        return {"ok": True, "routine": self._routine_payload(row)}

    # ---- /v1/agent-files: the office brain editor reads and writes the ----
    # profile's own files. Only files Hermes actually reads are exposed, at
    # the paths it reads them from; anything else is a fake the editor used to
    # keep in the adapter's memory (lost on restart, never seen by the agent).
    AGENT_FILE_PATHS = {
        "SOUL.md": "SOUL.md",
        "AGENTS.md": "AGENTS.md",
        "USER.md": "memories/USER.md",
        "MEMORY.md": "memories/MEMORY.md",
    }
    AGENT_FILE_MAX_BYTES = 256 * 1024
    AGENT_PROFILE_PATTERN = r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}"

    def _agent_file_location(self, profile: Any, name: Any) -> tuple[str, str, str, str]:
        profile_name = profile.strip() if isinstance(profile, str) else ""
        if not profile_name:
            profile_name = "default"
        if profile_name != "default" and not re.fullmatch(self.AGENT_PROFILE_PATTERN, profile_name):
            raise BridgeError(400, "invalid profile")
        file_name = name.strip() if isinstance(name, str) else ""
        relative = self.AGENT_FILE_PATHS.get(file_name)
        if relative is None:
            raise BridgeError(400, "unsupported file")
        home = "/opt/data" if profile_name == "default" else f"/opt/data/profiles/{profile_name}"
        return profile_name, file_name, home, relative

    def _agent_file_exec(
        self, target: "RuntimeTarget", script: str, args: list[str], stdin: str | None = None
    ) -> str:
        if not target.container_ref:
            raise BridgeError(503, "runtime container unavailable")
        command = [self.sync.python_bin, "exec"]
        if stdin is not None:
            command.append("-i")
        command += [
            "--user", "10000:10000",
            target.container_ref,
            "/opt/hermes/.venv/bin/python3", "-c", script, *args,
        ]
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                command, check=False, capture_output=True, text=True, timeout=30, input=stdin,
            )
        if completed.returncode != 0:
            raise BridgeError(502, TaskOpRunner._stderr_tail(completed))
        return completed.stdout or ""

    def agent_file(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        target = self._target(runtime_id)
        profile, name, home, relative = self._agent_file_location(
            _first_query(query, "profile"), _first_query(query, "name")
        )
        script = (
            "import json,pathlib,sys\n"
            "p=pathlib.Path(sys.argv[1])/sys.argv[2]\n"
            "ok=p.is_file()\n"
            "print(json.dumps({'missing': not ok, 'content': p.read_text(encoding='utf-8',errors='replace') if ok else None}))\n"
        )
        try:
            payload = json.loads(self._agent_file_exec(target, script, [home, relative]) or "{}")
        except json.JSONDecodeError:
            raise BridgeError(502, "file unreadable") from None
        return {
            "profile": profile,
            "name": name,
            "missing": bool(payload.get("missing")),
            "content": payload.get("content") if isinstance(payload.get("content"), str) else None,
        }

    def write_agent_file(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise BridgeError(400, "invalid request body")
        runtime_value = payload.get("runtime_id")
        runtime_id = self._runtime_id(runtime_value if isinstance(runtime_value, str) else None)
        target = self._target(runtime_id)
        profile, name, home, relative = self._agent_file_location(
            payload.get("profile"), payload.get("name")
        )
        content = payload.get("content")
        if not isinstance(content, str):
            raise BridgeError(400, "content must be a string")
        if len(content.encode("utf-8")) > self.AGENT_FILE_MAX_BYTES:
            raise BridgeError(413, "file too large")
        # Atomic replace next to the file so a crash mid-write never leaves a
        # half-written SOUL.md for the agent to read.
        script = (
            "import os,pathlib,sys\n"
            "p=pathlib.Path(sys.argv[1])/sys.argv[2]\n"
            "p.parent.mkdir(parents=True, exist_ok=True)\n"
            "data=sys.stdin.read()\n"
            "tmp=p.with_name(p.name+'.hub-tmp')\n"
            "tmp.write_text(data, encoding='utf-8')\n"
            "os.replace(tmp, p)\n"
            "print(len(data.encode('utf-8')))\n"
        )
        out = self._agent_file_exec(target, script, [home, relative], stdin=content)
        try:
            written = int((out or "0").strip() or "0")
        except ValueError:
            written = len(content.encode("utf-8"))
        return {"ok": True, "profile": profile, "name": name, "bytes": written}

    # ---- /v1/skills/search: the upstream Skills Hub, live ------------------
    # `hermes skills search <q> --json` queries the open-source registries the
    # runtime image knows (official openai/anthropic skills, skills.sh,
    # ClawHub, LobeHub, browse.sh, GitHub taps). The container reaches them
    # directly (verified 2026-09-07: 5 results in 6 s). Installs stay on the
    # audited personal-op path (`skills install`), this is discovery only.
    SKILL_HUB_SOURCES = frozenset({
        "all", "official", "skills-sh", "well-known", "github", "clawhub", "lobehub",
        "browse-sh", "nvidia", "openai", "anthropic", "huggingface", "voltagent",
        "gstack", "minimax",
    })
    SKILL_SEARCH_QUERY_PATTERN = r"[A-Za-z0-9][A-Za-z0-9 ._+-]{0,79}"

    def search_skills(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        target = self._target(runtime_id)
        if not target.container_ref:
            raise BridgeError(503, "runtime container unavailable")
        text = (_first_query(query, "q") or "").strip()
        if not re.fullmatch(self.SKILL_SEARCH_QUERY_PATTERN, text):
            raise BridgeError(400, "invalid query")
        source = (_first_query(query, "source") or "all").strip()
        if source not in self.SKILL_HUB_SOURCES:
            raise BridgeError(400, "invalid source")
        try:
            limit = int(_first_query(query, "limit") or "12")
        except ValueError:
            raise BridgeError(400, "invalid limit") from None
        limit = max(1, min(limit, 50))
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.sync.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", "HERMES_HOME=/opt/data",
                    target.container_ref,
                    "hermes", "skills", "search", text,
                    "--source", source, "--limit", str(limit), "--json",
                ],
                check=False, capture_output=True, text=True, timeout=90,
            )
        if completed.returncode != 0:
            raise BridgeError(502, TaskOpRunner._stderr_tail(completed))
        try:
            rows = json.loads(completed.stdout or "[]")
        except json.JSONDecodeError:
            raise BridgeError(502, "search returned invalid JSON") from None
        results = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            identifier = row.get("identifier")
            if not isinstance(identifier, str) or not identifier.strip():
                continue
            results.append({
                "name": str(row.get("name") or identifier),
                "identifier": identifier.strip(),
                "source": str(row.get("source") or ""),
                "trustLevel": str(row.get("trust_level") or ""),
                "description": str(row.get("description") or ""),
            })
        return {"query": text, "source": source, "results": results[:limit]}

    def list_routines(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        target = self._cron_target(runtime_id, _first_query(query, "profile") or "default")
        rows = self._collect_routines(target)
        return {
            "routines": [self._routine_payload(row) for row in rows],
            # Which POST ops are real on this worker (see the section comment).
            "ops": dict(self.ROUTINE_OPS_DESCRIPTOR),
        }

    def mutate_routine(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise BridgeError(400, "invalid request body")
        runtime_value = payload.get("runtime_id")
        runtime_id = self._runtime_id(
            runtime_value if isinstance(runtime_value, str) else None
        )
        target = self._cron_target(runtime_id, payload.get("profile", "default"))
        self._routines_sync()
        op = payload.get("op")
        if op not in self.ROUTINE_OPS:
            raise BridgeError(400, "unknown op")
        if op == "add":
            return self._add_routine(target, runtime_id, payload)
        if op == "remove":
            return self._remove_routine(target, payload)
        if op == "run":
            return self._run_routine(target, payload)
        return self._patch_routine(target, runtime_id, payload)

    def _patch_routine(
        self, target: "RuntimeTarget", runtime_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        routine_value = payload.get("routine_id")
        routine_id = routine_value if isinstance(routine_value, str) else ""
        if not re.fullmatch(self.ROUTINE_ID_PATTERN, routine_id):
            raise BridgeError(400, "invalid routine id")
        unsupported = sorted(
            set(payload) - {"runtime_id", "profile", "op", "routine_id", *self.ROUTINE_OPS_DESCRIPTOR["patch"]}
        )
        if unsupported:
            raise BridgeError(501, f"unsupported patch field: {unsupported[0]}")
        if payload.get("enabled") is None and not any(
            key in payload for key in ("name", "schedule", "prompt")
        ):
            raise BridgeError(400, "missing enabled")
        rows = self._collect_routines(target)
        row = next((r for r in rows if r["routine_id"] == routine_id), None)
        if row is None:
            raise BridgeError(404, "routine not found")
        # Name / schedule / prompt ride `hermes cron edit`; enabled rides the
        # pause/resume pair below. One request may carry both.
        edit_args: list[str] = []
        if "name" in payload:
            name = self._payload_text(payload, "name", self.ROUTINE_NAME_MAX, required=True)
            edit_args += ["--name", str(name)]
        if "schedule" in payload:
            edit_args += ["--schedule", str(self._routine_schedule(payload, required=True))]
        if "prompt" in payload:
            prompt = self._payload_text(payload, "prompt", self.ROUTINE_PROMPT_MAX, required=True)
            edit_args += ["--prompt", str(prompt)]
        if edit_args:
            self._cron_cli(target, "edit", routine_id, *edit_args)
        enabled = payload.get("enabled")
        if enabled is None:
            if not edit_args:
                raise BridgeError(400, "missing enabled")
            rows = self._collect_routines(target)
            row = next((r for r in rows if r["routine_id"] == routine_id), None)
            if row is None or ("name" in payload and row.get("name") != payload["name"].strip()):
                raise BridgeError(502, "schedule edit could not be confirmed")
            if "schedule" in payload and row.get("schedule_display") != payload["schedule"].strip():
                raise BridgeError(502, "schedule edit could not be confirmed")
            return {"ok": True, "routine": self._routine_payload(row)}
        if not isinstance(enabled, bool):
            raise BridgeError(400, "missing enabled")
        if row["enabled"] == enabled:
            return {"ok": True, "routine": self._routine_payload(row)}
        with KANBAN_CLI_LOCK:
            completed = subprocess.run(
                [
                    self.sync.python_bin, "exec",
                    "--user", "10000:10000",
                    "--env", f"HERMES_HOME={ProfileScope(getattr(target, 'cron_profile', 'default')).home}",
                    target.container_ref,
                    "hermes", "cron", "resume" if enabled else "pause", routine_id,
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=30,
            )
        if completed.returncode != 0:
            raise BridgeError(502, TaskOpRunner._stderr_tail(completed))
        # Read the store back so the answer is the scheduler's truth, not an
        # assumption; push the fresh snapshot to the Supabase mirror
        # best-effort so the hub's attention rollup catches up immediately.
        rows = self._collect_routines(target)
        row = next(
            (r for r in rows if r["routine_id"] == routine_id),
            None,
        )
        if row is None or row["enabled"] != enabled:
            raise BridgeError(502, "schedule change could not be confirmed")
        try:
            routines = self._routines_sync()
            if getattr(target, "cron_profile", "default") == "default":
                routines.names[runtime_id] = {
                    str(r["routine_id"]): str(r.get("name") or r["routine_id"])
                    for r in rows
                    if r.get("routine_id")
                }
            routines.bridge.sync_agent_routines(runtime_id, rows, getattr(target, "cron_profile", "default"))
        except Exception:  # noqa: BLE001 - mirror freshness must never fail the write
            pass
        return {"ok": True, "routine": self._routine_payload(row)}

    # ---- /v1/usage: the office spend chart reads the hub's numbers ----------
    # Per-day cost/token aggregates from model_usage_rollups — the same table
    # the hub's spend meter reads (app/api/usage/model/route.ts), filled
    # hourly by ModelUsageRollup from the gateway's droplet-local ledger. The
    # bridge sums the per-provider/model rows into one row per day so the
    # office charts the numbers the hub already shows instead of keeping a
    # second set of books. The read rides the worker's own Supabase session
    # (RLS: workers select rows for runtimes they serve —
    # 20260825170000_worker_reads_usage_rollups.sql).

    USAGE_DEFAULT_DAYS = 30
    # The rollup RPC refuses rows older than 60 days; 90 keeps headroom for
    # retention changes without letting a caller ask for years.
    USAGE_MAX_DAYS = 90

    @staticmethod
    def _usage_int(value: Any) -> int:
        return value if isinstance(value, int) and not isinstance(value, bool) else 0

    @staticmethod
    def _usage_cost(value: Any) -> float | None:
        """est_cost_usd as PostgREST serializes numeric: number or string."""
        if isinstance(value, bool) or value is None:
            return None
        if isinstance(value, (int, float)):
            return float(value)
        if isinstance(value, str):
            try:
                return float(value)
            except ValueError:
                return None
        return None

    def usage(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        # Same serving check as every other route: this worker only answers
        # for runtimes it actually hosts, even though the read is Supabase-side.
        self._target(runtime_id)
        if self.supabase is None:
            raise BridgeError(503, "usage not configured")
        days_value = _first_query(query, "days")
        days = self.USAGE_DEFAULT_DAYS
        if days_value is not None:
            try:
                days = int(days_value)
            except ValueError as error:
                raise BridgeError(400, "invalid days") from error
            if not 1 <= days <= self.USAGE_MAX_DAYS:
                raise BridgeError(400, "invalid days")
        start = (datetime.now(UTC).date() - timedelta(days=days - 1)).isoformat()
        try:
            rows = self.supabase.rest(
                "model_usage_rollups",
                query=[
                    (
                        "select",
                        "day,requests,prompt_tokens,completion_tokens,"
                        "unmetered_requests,est_cost_usd",
                    ),
                    ("runtime_id", f"eq.{runtime_id}"),
                    ("day", f"gte.{start}"),
                    ("order", "day.asc"),
                ],
            )
        except Exception as error:  # noqa: BLE001 - a broken read is a 502, not a stack
            print(
                f"usage_bridge_read_failed runtime={runtime_id[:8]} "
                f"type={type(error).__name__}",
                flush=True,
            )
            raise BridgeError(502, "usage unreadable") from error
        if not isinstance(rows, list):
            raise BridgeError(502, "usage unreadable")
        per_day: dict[str, dict[str, Any]] = {}
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("day"), str):
                continue
            day = row["day"]
            entry = per_day.setdefault(day, {
                "day": day,
                "requests": 0,
                "promptTokens": 0,
                "completionTokens": 0,
                "unmeteredRequests": 0,
                # Null when no priced row exists that day (no price-map entry)
                # — unpriced, which is not the same claim as free.
                "estCostUsd": None,
            })
            entry["requests"] += self._usage_int(row.get("requests"))
            entry["promptTokens"] += self._usage_int(row.get("prompt_tokens"))
            entry["completionTokens"] += self._usage_int(row.get("completion_tokens"))
            entry["unmeteredRequests"] += self._usage_int(row.get("unmetered_requests"))
            cost = self._usage_cost(row.get("est_cost_usd"))
            if cost is not None:
                entry["estCostUsd"] = round((entry["estCostUsd"] or 0.0) + cost, 4)
        return {"days": [per_day[day] for day in sorted(per_day)]}

    # ---- /v1/skills: the office marketplace reads the runtime's skills ------
    # The installed-skill inventory the hub's Skills page already shows:
    # personal_skills_mirror rows, kept fresh by PersonalMirror.mirror_skills
    # (SKILL.md frontmatter + config.yaml's skills.disabled, synced every 45s).
    # The read rides the worker's own Supabase session (RLS: "assigned workers
    # read skills mirror", 20260807144100_personal_persona_skills.sql). A
    # runtime with no mirror rows (company containers are not mirrored) is an
    # empty inventory, not an error — same contract as an unsynced board.

    def skills(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        # Same serving check as every other runtime-keyed route: this worker
        # only answers for runtimes it hosts, even though the read is
        # Supabase-side.
        self._target(runtime_id)
        if self.supabase is None:
            raise BridgeError(503, "skills not configured")
        try:
            rows = self.supabase.rest(
                "personal_skills_mirror",
                query=[
                    ("select", "name,description,source,enabled"),
                    ("runtime_id", f"eq.{runtime_id}"),
                    ("order", "name.asc"),
                ],
            )
        except Exception as error:  # noqa: BLE001 - a broken read is a 502, not a stack
            print(
                f"skills_bridge_read_failed runtime={runtime_id[:8]} "
                f"type={type(error).__name__}",
                flush=True,
            )
            raise BridgeError(502, "skills unreadable") from error
        if not isinstance(rows, list):
            raise BridgeError(502, "skills unreadable")
        skills = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            name = row.get("name")
            source = row.get("source")
            if not isinstance(name, str) or not name.strip():
                continue
            if not isinstance(source, str) or not source.strip():
                continue
            name = name.strip()
            description = row.get("description")
            enabled = row.get("enabled")
            skills.append({
                # The mirror keys skills by name (the skill directory /
                # frontmatter name is the container's stable identifier), so
                # the key and the display name coincide today.
                "key": name,
                "name": name,
                "description": description if isinstance(description, str) and description else None,
                "enabled": enabled if isinstance(enabled, bool) else True,
                "source": source.strip(),
            })
        return {"skills": skills}

    # ---- /v1/notifications: the office inbox reads the hub bell's feed ------
    # The same personal_notifications rows (and unread count) the hub bell
    # serves (app/api/notifications/route.ts), read through the bridge-gated
    # RPCs (20260825180000_office_notifications_bridge.sql) with the tenant
    # identity the office adapter hands over. Unlike the runtime-keyed routes
    # this one is (org, user)-keyed — notifications belong to a person, not a
    # container — so there is no _target() check; the RPC scopes the rows.

    NOTIFICATIONS_DEFAULT_LIMIT = 30
    NOTIFICATIONS_MAX_LIMIT = 30

    @staticmethod
    def _owner_uuid(value: Any, label: str) -> str:
        if not isinstance(value, str) or not re.fullmatch(
            r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", value
        ):
            raise BridgeError(400, f"invalid {label}")
        return value

    def notifications(self, query: dict[str, list[str]]) -> dict[str, Any]:
        org_id = self._owner_uuid(_first_query(query, "org"), "org")
        user_id = self._owner_uuid(_first_query(query, "user"), "user")
        limit_value = _first_query(query, "limit")
        limit = self.NOTIFICATIONS_DEFAULT_LIMIT
        if limit_value is not None:
            try:
                limit = int(limit_value)
            except ValueError as error:
                raise BridgeError(400, "invalid limit") from error
            if not 1 <= limit <= self.NOTIFICATIONS_MAX_LIMIT:
                raise BridgeError(400, "invalid limit")
        if self.supabase is None:
            raise BridgeError(503, "notifications not configured")
        try:
            result = self.supabase.rest(
                "rpc/list_office_notifications",
                method="POST",
                payload={
                    "target_organization_id": org_id,
                    "target_user_id": user_id,
                    "target_limit": limit,
                },
            )
        except Exception as error:  # noqa: BLE001 - a broken read is a 502, not a stack
            print(
                f"notifications_bridge_read_failed org={org_id[:8]} "
                f"type={type(error).__name__}",
                flush=True,
            )
            raise BridgeError(502, "notifications unreadable") from error
        if not isinstance(result, dict) or not isinstance(result.get("notifications"), list):
            raise BridgeError(502, "notifications unreadable")
        rows = []
        for row in result["notifications"]:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str):
                continue
            rows.append({
                "id": row["id"],
                "eventKind": row.get("event_kind"),
                "title": row.get("title"),
                "body": row.get("body"),
                "hubLink": row.get("hub_link"),
                "status": row.get("status"),
                "errorCode": row.get("error_code"),
                "readAt": row.get("read_at"),
                "createdAt": row.get("created_at"),
            })
        unread = result.get("unread")
        return {
            "notifications": rows,
            "unread": unread if isinstance(unread, int) and not isinstance(unread, bool) else 0,
        }

    def mark_notifications_read(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise BridgeError(400, "invalid request body")
        org_id = self._owner_uuid(payload.get("org"), "org")
        user_id = self._owner_uuid(payload.get("user"), "user")
        if payload.get("action") != "mark_all_read":
            raise BridgeError(400, "invalid action")
        if self.supabase is None:
            raise BridgeError(503, "notifications not configured")
        try:
            result = self.supabase.rest(
                "rpc/mark_office_notifications_read",
                method="POST",
                payload={
                    "target_organization_id": org_id,
                    "target_user_id": user_id,
                },
            )
        except Exception as error:  # noqa: BLE001 - a broken write is a 502, not a stack
            print(
                f"notifications_bridge_mark_failed org={org_id[:8]} "
                f"type={type(error).__name__}",
                flush=True,
            )
            raise BridgeError(502, "notifications update failed") from error
        marked = result.get("marked") if isinstance(result, dict) else None
        return {
            "ok": True,
            "marked": marked if isinstance(marked, int) and not isinstance(marked, bool) else 0,
        }

    # ---- /v1/activity: durable run history for the office audit log ---------
    # Recent task executions, served from the guardian's board snapshot plus
    # the newest run per task (latest_runs). The container's kanban store is
    # the durable source here: the 2026-08-08 decision retired the Supabase
    # runs mirror, so runtime_agent_task_runs only holds pre-decision rows and
    # a credentialed Supabase read would serve stale history. Reading the
    # snapshot instead costs nothing per request and needs no RLS policy.

    ACTIVITY_DEFAULT_LIMIT = 50
    ACTIVITY_MAX_LIMIT = 100

    # CLI run outcomes → the audit log's two-state verdict. Anything the CLI
    # marks as not-success reads as an error; an open outcome stays null
    # (still running).
    ACTIVITY_ERROR_OUTCOMES = frozenset({"failed", "error", "cancelled"})

    def activity(self, query: dict[str, list[str]]) -> dict[str, Any]:
        runtime_id = self._runtime_id(_first_query(query, "runtime_id"))
        limit_value = _first_query(query, "limit")
        limit = self.ACTIVITY_DEFAULT_LIMIT
        if limit_value is not None:
            try:
                limit = int(limit_value)
            except ValueError as error:
                raise BridgeError(400, "invalid limit") from error
            if not 1 <= limit <= self.ACTIVITY_MAX_LIMIT:
                raise BridgeError(400, "invalid limit")
        rows = self.sync.boards.get(runtime_id)
        if rows is None:
            # Same contract as /v1/board: "not synced yet" is an empty list,
            # and the next poll (seconds later) has the snapshot.
            return {"activity": []}
        latest = self.sync.latest_runs.get(runtime_id, {})
        entries = []
        for row in rows:
            task_id = row["task_id"]
            run = latest.get(task_id)
            started_at = row.get("started_at")
            finished_at = row.get("completed_at")
            if run is None and started_at is None and finished_at is None:
                # Never executed: a backlog card is not history.
                continue
            run_ref = None
            status = row["status"]
            outcome = None
            error = None
            if isinstance(run, dict):
                ref = run.get("run_ref")
                if isinstance(ref, int) and not isinstance(ref, bool):
                    run_ref = ref
                if isinstance(run.get("status"), str):
                    status = run["status"]
                raw_outcome = run.get("outcome")
                if isinstance(raw_outcome, str) and raw_outcome:
                    outcome = (
                        "error" if raw_outcome in self.ACTIVITY_ERROR_OUTCOMES else "ok"
                    )
                if isinstance(run.get("error"), str):
                    error = run["error"]
            elif row["status"] == "done":
                # No run detail cached yet, but the board says it finished.
                outcome = "ok"
            entries.append({
                # Stable per attempt where the run ref is known, per task
                # otherwise — what the office dedupes durable rows on.
                "id": f"{task_id}#{run_ref}" if run_ref is not None else task_id,
                "taskId": task_id,
                "runRef": run_ref,
                "title": row["title"],
                "assignee": row.get("assignee"),
                "status": status,
                "outcome": outcome,
                "error": error,
                "startedAt": started_at,
                "finishedAt": finished_at,
                # The gateway session the run rode on, when the CLI recorded
                # one: lets the office fold its live lifecycle log into this.
                "sessionId": row.get("session_id"),
            })
        # Newest activity first: last touch (finish, else start) wins. The
        # snapshot's ISO timestamps share one format, so text order is time
        # order.
        entries.sort(
            key=lambda entry: entry["finishedAt"] or entry["startedAt"] or "",
            reverse=True,
        )
        return {"activity": entries[:limit]}


class KanbanBridgeHandler(http.server.BaseHTTPRequestHandler):
    server_version = "HermesKanbanBridge/1.0"
    bridge: KanbanBridge | None = None

    def log_message(self, _format: str, *_args: Any) -> None:
        return

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            # The Hub hung up first — a /v1/changes long-poll whose SSE client
            # went away, a closed tab. Nothing to answer, nothing to log:
            # 2026-09-07 this was 800+ tracebacks a day in the journal.
            return

    def _authorized(self) -> bool:
        bridge = self.bridge
        if bridge is None or not bridge.token:
            return False
        return self.headers.get("Authorization", "") == f"Bearer {bridge.token}"

    def do_GET(self) -> None:  # noqa: N802
        bridge = self.bridge
        if bridge is None or not self._authorized():
            self._json(401, {"error": "unauthorized"})
            return
        parsed = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if parsed.path in {"/v1/board", "/v1/task", "/v1/changes", "/v1/assignees", "/v1/activity"}:
                runtime_id = bridge._runtime_id(_first_query(query, "runtime_id"))
                bridge = bridge.for_board(runtime_id, _first_query(query, "board") or "default")
                if bridge.sync.board_scope.name != "default":
                    bridge.refresh_board({"runtime_id": runtime_id})
            if parsed.path == "/v1/boards":
                self._json(200, bridge.list_boards(query))
            elif parsed.path == "/v1/board":
                self._json(200, bridge.board(query))
            elif parsed.path == "/v1/task":
                self._json(200, bridge.task(query))
            elif parsed.path == "/v1/changes":
                self._json(200, bridge.changes(query))
            elif parsed.path == "/v1/assignees":
                self._json(200, bridge.assignees(query))
            elif parsed.path == "/v1/routines":
                self._json(200, bridge.list_routines(query))
            elif parsed.path == "/v1/executions":
                self._json(200, bridge.execution_history(query))
            elif parsed.path == "/v1/usage":
                self._json(200, bridge.usage(query))
            elif parsed.path == "/v1/skills":
                self._json(200, bridge.skills(query))
            elif parsed.path == "/v1/notifications":
                self._json(200, bridge.notifications(query))
            elif parsed.path == "/v1/activity":
                self._json(200, bridge.activity(query))
            elif parsed.path == "/v1/agent-files":
                self._json(200, bridge.agent_file(query))
            elif parsed.path == "/v1/skills/search":
                self._json(200, bridge.search_skills(query))
            else:
                self._json(404, {"error": "not found"})
        except BridgeError as error:
            self._json(error.status, {"error": error.message})
        except Exception as error:  # noqa: BLE001 - never leak internals to the Hub
            print(f"kanban_bridge_failed path={parsed.path} type={type(error).__name__}", flush=True)
            self._json(502, {"error": "bridge failure"})

    # A board mutation is one small JSON document; anything bigger is a bug
    # or an abuse attempt, not a card.
    # Board mutations are small; a brain-file write may carry a 256 KiB file.
    MAX_POST_BYTES = 320 * 1024

    def do_POST(self) -> None:  # noqa: N802
        bridge = self.bridge
        if bridge is None or not self._authorized():
            self._json(401, {"error": "unauthorized"})
            return
        parsed = urllib.parse.urlsplit(self.path)
        try:
            if parsed.path not in (
                "/v1/task", "/v1/presence", "/v1/routines", "/v1/notifications", "/v1/refresh",
                "/v1/agent-files", "/v1/approvals/sync",
            ):
                self._json(404, {"error": "not found"})
                return
            try:
                length = int(self.headers.get("Content-Length") or "0")
            except ValueError:
                length = -1
            if length <= 0 or length > self.MAX_POST_BYTES:
                raise BridgeError(400, "invalid request body")
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                raise BridgeError(400, "invalid request body") from error
            if parsed.path in {"/v1/task", "/v1/refresh"}:
                if not isinstance(payload, dict): raise BridgeError(400, "invalid request body")
                runtime_id = bridge._runtime_id(payload.get("runtime_id"))
                bridge._board_catalogs.pop(runtime_id, None)
                bridge = bridge.for_board(runtime_id, payload.get("board", "default"))
            if parsed.path == "/v1/approvals/sync":
                self._json(200, bridge.sync_approval(payload))
            elif parsed.path == "/v1/presence":
                self._json(200, bridge.report_presence(payload))
            elif parsed.path == "/v1/routines":
                self._json(200, bridge.mutate_routine(payload))
            elif parsed.path == "/v1/notifications":
                self._json(200, bridge.mark_notifications_read(payload))
            elif parsed.path == "/v1/refresh":
                self._json(200, bridge.refresh_board(payload))
            elif parsed.path == "/v1/agent-files":
                self._json(200, bridge.write_agent_file(payload))
            else:
                self._json(200, bridge.mutate_task(payload))
        except BridgeError as error:
            self._json(error.status, {"error": error.message})
        except Exception as error:  # noqa: BLE001 - never leak internals to the Hub
            print(f"kanban_bridge_failed path={parsed.path} type={type(error).__name__}", flush=True)
            self._json(502, {"error": "bridge failure"})


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--health-only", action="store_true")
    args = parser.parse_args()
    poll_interval = max(0.5, float(os.environ.get("POLL_INTERVAL_SECONDS", "1.0")))
    runtime = HermesRuntime()
    bridge = SupabaseBridge(runtime.runtime_ids)
    provisioner = PersonalProvisioner()
    company_config = CompanyConfigApplier()
    brain_release = BrainReleaseApplier()
    offboarder = PersonalOffboarder()
    personal_imports = PersonalImportJobHandler()
    job_hunts = JobHuntRunHandler()
    cron_collector = CronOutputCollector()
    routines = RoutinesSync(bridge)
    company_base = CompanyBaseRefresher()
    learning_proposals = LearningProposalSync()
    bootstrap_miner = BrainBootstrapMiner()
    model_usage = ModelUsageRollup()
    insights_sync = RuntimeInsightsSync()
    bot_identities = BotIdentitySync()
    profile_multiplex = ProfileMultiplexSync()
    exporter = PersonalExporter()
    personal_ops = PersonalOps()
    personal_mirror = PersonalMirror(helper=personal_ops.helper)
    trigger_relay = TriggerFireRelay(helper=personal_ops.helper)
    bridge.authenticate()
    runtime.health(strict=args.health_only)
    bridge.heartbeat()
    if args.health_only:
        print("runtime_bridge_health=ok")
        return 0

    # Bridge auth and runtime health both passed, so tell systemd we're live.
    # WatchdogSec in the unit must stay comfortably above the stream deadline
    # plus one Slack delivery and one cron read so a busy loop never trips it.
    sd_notify("READY=1")

    # One Hermes Hub deployment == one Slack workspace, by policy. An unset
    # team id means every Slack-side gate silently degrades to "any workspace
    # that holds the signing relationship"; say so loudly instead of silently.
    if (
        os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
        and not os.environ.get("MY_SAAD_SLACK_TEAM_ID", "").strip()
    ):
        print(
            "slack_team_gate=unset warning=accepting_any_workspace "
            "set MY_SAAD_SLACK_TEAM_ID to pin the single supported workspace",
            flush=True,
        )

    stopping = False
    approval_stop = threading.Event()

    def stop(_signum, _frame) -> None:
        nonlocal stopping
        stopping = True
        approval_stop.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    last_heartbeat = 0.0
    last_cron_collect = 0.0
    last_approval_notify = 0.0
    kanban_sync = KanbanSync()
    kanban_notifier = KanbanNotifier()
    task_op_runner = TaskOpRunner()
    approval_sync = ApprovalSync()
    personal_notifier = PersonalNotifier()
    stagger_startup_periodics(
        personal_ops=personal_ops,
        trigger_relay=trigger_relay,
        personal_notifier=personal_notifier,
        learning_proposals=learning_proposals,
        personal_mirror=personal_mirror,
        bootstrap_miner=bootstrap_miner,
        model_usage=model_usage,
        company_base=company_base,
        insights_sync=insights_sync,
    )
    runtime_ref = _RuntimeRef(runtime)
    if args.once:
        # One-shot mode (systemd oneshot / tests): mirror + notify once inline,
        # then let the loop's single pass take over.
        try:
            kanban_guardian_once(
                bridge, runtime, kanban_sync, kanban_notifier, personal_notifier, routines
            )
            task_op = bridge.claim_task_op()
            if task_op:
                process_task_op(bridge, runtime, task_op_runner, task_op)
        except BaseException as error:
            print(f"kanban_once_pass_failed type={type(error).__name__}", flush=True)
        approval_sync.sync_all(bridge, runtime.targets.values())
    else:
        threading.Thread(
            target=approval_guardian_loop,
            args=(bridge, runtime_ref, approval_stop),
            name="approval-guardian", daemon=True,
        ).start()
        # The long-lived service runs the board + notifications on their own
        # thread so a long agent turn can never freeze the mirror or silence a
        # blocked card (2026-08-08 incident). Daemon: it dies with the worker.
        threading.Thread(
            target=kanban_guardian_loop,
            args=(
                bridge, runtime_ref, kanban_sync, kanban_notifier,
                personal_notifier, routines, threading.Event(),
            ),
            name="kanban-guardian",
            daemon=True,
        ).start()
        threading.Thread(
            target=capability_recovery_loop,
            args=(bridge, runtime_ref, kanban_sync, threading.Event()),
            name="task-capability-recovery", daemon=True,
        ).start()
        # Dashboard ops get the same treatment: a long turn must not leave an
        # unblock/archive/comment queued indefinitely (2026-08-08 incident).
        threading.Thread(
            target=task_op_loop,
            args=(
                bridge, runtime_ref, task_op_runner, kanban_sync,
                kanban_notifier, personal_notifier, routines, threading.Event(),
            ),
            name="task-ops",
            daemon=True,
        ).start()
        # Agent-to-agent messages: the worker is the peer. A Bot Chat turn on
        # the target runtime can take minutes, so it never rides the main tick.
        PeerMessageRelay(runtime, bridge).start()
        print("peer_message_relay_started", flush=True)
        # Live read bridge for the Hub: board/card/assignee reads go straight
        # to the containers; Supabase mirrors no task content anymore.
        bridge_token = os.environ.get("HERMES_HUB_BRIDGE_TOKEN", "").strip()
        if bridge_token:
            KanbanBridgeHandler.bridge = KanbanBridge(
                runtime_ref, bridge_token, kanban_sync, supabase=bridge,
                routines=routines,
            )
            try:
                httpd = http.server.ThreadingHTTPServer(
                    ("127.0.0.1", KANBAN_BRIDGE_PORT), KanbanBridgeHandler
                )
            except OSError as error:
                print(f"kanban_bridge_start_failed detail={error}", flush=True)
            else:
                threading.Thread(
                    target=httpd.serve_forever, name="kanban-bridge", daemon=True
                ).start()
                print(f"kanban_bridge_listening port={KANBAN_BRIDGE_PORT}", flush=True)
    while not stopping:
        # Top of every iteration: pet the systemd watchdog. sd_notify() is
        # itself a no-op without a NOTIFY_SOCKET, and — corrected per S7 in
        # the 20260807 integration review — the units this worker actually
        # ships (infra/runtime/hermes-runtime-worker*.service) are Type=simple
        # with no WatchdogSec=, so systemd is not currently watching for this
        # ping at all: a hang anywhere below is NOT detected today, silent or
        # otherwise. The call is kept so flipping those units to Type=notify
        # with a WatchdogSec= is a one-line infra change, not a code change,
        # whenever that's prioritized.
        sd_notify("WATCHDOG=1")
        if time.monotonic() - last_heartbeat >= 10:
            bridge.heartbeat()
            last_heartbeat = time.monotonic()
        # S7 (20260807 integration review): per-iteration budget. Staggered
        # startup offsets (see stagger_startup_periodics) keep these from all
        # coming due together on a fresh restart, but two periodics can still
        # land on the same tick in steady state (their intervals can drift
        # into alignment, or a slow tick can leave several simultaneously
        # due). Capping this block at ONE heavy periodic per iteration means
        # the worst case is "one extra ~1s tick of latency", never "N heavy
        # syncs serially block the chat-job claim below". A tick that runs
        # none of these still reaches bridge.claim() at essentially the same
        # cost as before.
        budget = HeavyPeriodicBudget()
        if (
            budget.open()
            and cron_collector.configured
            and time.monotonic() - last_cron_collect >= CRON_COLLECT_INTERVAL_SECONDS
        ):
            # Reads `runtime` fresh each pass: provisioning below rebinds it.
            cron_collector.collect_all(runtime.targets.values(), profiles=routines.registered_profiles)
            last_cron_collect = time.monotonic()
            budget.spend()
        if budget.open() and not args.once and model_usage.due():
            # Hourly rollup of the model gateway's spend ledger into
            # model_usage_rollups; prunes + WAL-checkpoints the ledger.
            model_usage.run(bridge)
            budget.spend()
        if budget.open() and not args.once and insights_sync.due():
            # Daily in-container insights mirror (read-only inside each
            # runtime) into runtime_usage_daily.
            insights_sync.run(bridge, runtime.targets.values())
            budget.spend()
        if budget.open() and not args.once and profile_multiplex.due():
            # Keep every named profile reachable at /p/<profile>/: per-profile
            # API key + provider keys in its .env, api_server pinned off in its
            # config, multiplexing on for the default gateway.
            profile_multiplex.run(runtime.targets.values())
            budget.spend()
        if budget.open() and not args.once and bot_identities.due():
            # Mirror each installed Agent's name/description/colour into its
            # runtime profile so upstream Bot Mode shows the same identity.
            bot_identities.run(bridge, runtime.targets.values())
            budget.spend()
        if budget.open() and not args.once and time.monotonic() - last_approval_notify >= APPROVAL_NOTIFY_INTERVAL_SECONDS:
            # Only notification delivery remains on the heavy periodic queue.
            # Registration and decisions have independent per-runtime lanes.
            approval_sync.notify_all(bridge, runtime.targets.values())
            last_approval_notify = time.monotonic()
            budget.spend()
        if budget.open() and not args.once and routines.due():
            # The runtime's own cron scheduler mirrored into Supabase, same
            # worker-mediated pattern as the Kanban board.
            routines.sync_all(runtime)
            budget.spend()
        if budget.open() and not args.once and learning_proposals.due():
            # Mirror agent-drafted learning proposals out of personal
            # containers into the owner-only staging table, and delete
            # container files for resolved ones. Per-runtime failures are
            # swallowed inside sync_all.
            learning_proposals.sync_all(bridge, runtime.targets.values())
            budget.spend()
        if budget.open() and not args.once and company_base.due():
            # Daily Company Base re-snapshot safety net (mtime-guarded).
            company_base.refresh_all(bridge, runtime)
            budget.spend()
        if budget.open() and not args.once and bootstrap_miner.due():
            # Collect brain-bootstrap draft files into the Learning Inbox.
            bootstrap_miner.collect_all(bridge, runtime)
            budget.spend()
        if budget.open() and not args.once and personal_mirror.due():
            # skills / SOUL.md mirrors; per-runtime, per-duty failures are
            # swallowed inside run().
            personal_mirror.run(bridge, runtime)
            budget.spend()
        if budget.open() and not args.once and personal_ops.due():
            # Owner-enqueued persona/skills/trigger ops (claim path
            # swallows 404s until the migrations are applied).
            personal_ops.run(bridge, runtime)
            budget.spend()
        if budget.open() and not args.once and trigger_relay.due():
            # Hub-ingress trigger fires → `hermes webhook test` replay.
            trigger_relay.run(bridge, runtime)
            budget.spend()
        provisioning_job = bridge.claim_provisioning()
        if provisioning_job:
            if process_provisioning_job(bridge, provisioner, provisioning_job):
                runtime = HermesRuntime()
                bridge.runtime_ids = runtime.runtime_ids
                runtime_ref.runtime = runtime
            if args.once:
                break
            continue
        connection_job = bridge.claim_connection()
        if connection_job:
            process_connection_job(bridge, runtime, connection_job)
            if args.once:
                break
            continue
        company_integration_job = bridge.claim_company_integration()
        if company_integration_job:
            process_company_integration_job(bridge, runtime, company_integration_job)
            if args.once:
                break
            continue
        # Claim when either applier can serve: the pilot host has no
        # HERMES_COMPANY_CONFIG_PATH but does serve the company container, and
        # a job neither can handle is failed honestly instead of queuing forever.
        if company_config.configured or brain_release.enabled(runtime):
            company_config_job = bridge.claim_company_config()
            if company_config_job:
                if bootstrap_miner.matches(company_config_job):
                    # operation 'test' + request.kind 'brain_bootstrap':
                    # delegate mining to the company runtime via Kanban.
                    bootstrap_miner.process(bridge, runtime, company_config_job)
                else:
                    process_company_config_job(
                        bridge, company_config, brain_release, runtime, company_config_job
                    )
                    # Re-snapshot the shared /opt/company-base source after any
                    # brain_release job (no-op for plain config applies).
                    company_base.refresh_after_job(bridge, runtime, company_config_job)
                if args.once:
                    break
                continue
        offboarding = offboarder.claim(bridge)
        if offboarding:
            # Deprovision is the inverse of provisioning: when it drops a
            # runtime from the targets file, rebind so the loop stops serving it.
            if offboarder.process(bridge, runtime, offboarding):
                retired_runtime = str(offboarding.get("runtime_id") or "")
                if retired_runtime:
                    # Recorded before the rebind so the ledger write happens
                    # while this worker still plausibly serves the org.
                    bridge.record_lifecycle_event(retired_runtime, "runtime.retired")
                runtime = HermesRuntime()
                bridge.runtime_ids = runtime.runtime_ids
                runtime_ref.runtime = runtime
            if args.once:
                break
            continue
        # Retention sweep for offboarded workspaces: archives and their keys
        # are destroyed 30 days after creation. Self-throttled to 6h.
        offboarder.expire_due(bridge)
        # Takeout: encrypted workspace export (read-only tar out of the
        # container) + the 24h expiry sweep. Sweep is self-throttled to 15m.
        exporter.expire_due(bridge)
        export_job = exporter.claim(bridge)
        if export_job:
            exporter.process(bridge, runtime, export_job)
        import_job = personal_imports.claim(bridge)
        if import_job:
            # A Know Yourself import runs its two-stage pipeline synchronously,
            # the same single-threaded contract as every queue here; the lease
            # is renewed on each progress tick so long distills stay claimed.
            personal_imports.process(bridge, runtime, import_job)
            if args.once:
                break
            continue
        # Job Hunt: one pass of the six-stage application pipeline, plus the
        # daily scheduled run this queues for itself. Same single-threaded
        # contract as the import queue — the lease is renewed on each stage.
        if job_hunts.tick(bridge, runtime):
            if args.once:
                break
            continue
        # Task ops (create/comment/unblock/archive/stop/...) are claimed and
        # run by the background task-ops thread, so a long chat turn can never
        # leave a dashboard action queued indefinitely.
        notify_stranded_jobs(bridge)
        job = bridge.claim()
        if job:
            process_job(bridge, runtime, job)
            if args.once:
                break
            continue
        if args.once:
            break
        time.sleep(poll_interval)
    return 0


if __name__ == "__main__":
    try:
        exit_code = main()
    except Exception as error:
        print(f"runtime_bridge_startup=failed type={type(error).__name__}", file=sys.stderr)
        raise
    raise SystemExit(exit_code)
