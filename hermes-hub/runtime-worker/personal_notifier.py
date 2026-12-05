"""Proactive Slack DMs off the unified personal notification rail.

The other outbound legs (live turn replies, Kanban thread answers, approval
cards) all answer something the person said in Slack. This module is the one
that taps their shoulder first: events the worker already observes — a Kanban
card entering ``blocked``, a task run failing, a scheduled routine finishing —
become rows in ``personal_notifications`` (migration 20260807141000), and a
15-second delivery loop turns pending rows into top-level DMs.

Top-level on purpose: no ``thread_ts`` means each nudge can become its own
conversation via the thread-per-conversation session hash (20260806181545), so
replying to a nudge talks to Saad about that nudge in a clean session.

Privacy: bodies carry titles, routine names and error slugs — data the mirror
already persists. Routine run output stays on the host per
cron_output_collector.py's contract; only "routine X finished" transits.
Opt-in exception: HERMES_CRON_OUTBOX_INCLUDE_BODY=1 makes the outbox watcher
read the run file and deliver the digest text itself (chunked), for owners
who want the summary in Slack rather than a link. Off by default; flipping it
only affects the owner's own runtimes.

Everything here is dependency-injected (clock, Slack API callable, bridge) so
test_personal_notifier.py can drive open→post sequencing, quiet-hours math,
caps and dedupe without a network.
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from slack_format import (
    KANBAN_NOTIFY_SESSION_PREFIX,
    SLACK_PERMANENT_ERRORS,
    chunk_mrkdwn,
    hub_base,
    hub_conversation_link,
    markdown_to_mrkdwn,
)

try:  # zoneinfo ships with the stdlib on 3.9+; guard anyway for thin hosts.
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover - platform without zoneinfo
    ZoneInfo = None  # type: ignore[assignment]

DELIVERY_INTERVAL_SECONDS = 15.0
# Hard guard against a runaway writer turning the DM into a firehose. Counted
# over a rolling 24h of *sent* rows; suppressed rows do not consume budget.
DAILY_CAP = 10
# A nudge that sat pending this long (worker down, week off) is stale enough
# that delivering it late reads as noise; the bell still shows it.
PENDING_MAX_AGE_SECONDS = 24 * 3600
# Opt-in beats noise at pilot scale: kinds with no explicit rule row default on
# only where silence would hide a problem.
DEFAULT_ENABLED_KINDS = frozenset({
    "agent_run_completed",
    "agent_run_failed",
    "project_shared",
    "task_blocked_needs_input",
    "task_run_completed",
})
CLAIM_LIMIT = 20
# Full-digest delivery is opt-in (see the module docstring). Each event chunk
# stays well under Slack's 40k message cap and compose()'s own bound.
CRON_OUTBOX_INCLUDE_BODY = os.environ.get("HERMES_CRON_OUTBOX_INCLUDE_BODY", "").strip().lower() in {
    "1", "true", "yes",
}
CRON_OUTBOX_BODY_MAX_CHARS = 200_000
CRON_OUTBOX_CHUNK_CHARS = 3_500
# In-process retry budget for transient Slack failures before the row is
# marked failed; the per-pass claim lease already spaces the attempts out.
MAX_DELIVERY_ATTEMPTS = 3

# Kanban run outcomes that should reach the owner as an agent_run_failed DM.
# "crashed" (worker PID died), "gave_up" (circuit breaker / iteration budget),
# "spawn_failed", "timed_out" and "cancelled" are exactly the states a person
# wants to hear about — they used to be silent (2026-08-08: a blocked card
# with runs crashed + gave_up produced zero notifications by three rails).
FAILED_RUN_MARKERS = frozenset({
    "failed", "error", "failure", "crashed", "gave_up", "spawn_failed",
    "timed_out", "cancelled", "timeout", "deadline_exceeded",
})
COMPLETED_RUN_MARKERS = frozenset({"done", "completed", "success", "succeeded", "ok"})

# Routine outbox run files newer than this are candidates for an
# agent_run_completed event. The database dedupe key is the real guard; the
# window just keeps the enqueue chatter bounded after downtime.
ROUTINE_RUN_FRESH_SECONDS = 2 * 3600
RUN_NAME_PATTERN = re.compile(r"\A\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.md\Z")
JOB_ID_PATTERN = re.compile(r"\A[0-9a-f]{6,64}\Z")

def parse_iso_ts(value: Any) -> float | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def in_quiet_hours(
    start: Any,
    end: Any,
    tz_name: Any,
    at_epoch: float,
) -> bool:
    """Whether the owner's local clock is inside [start, end) hours.

    ``start == end`` (or either side missing) means no quiet window. A window
    that wraps midnight (22 → 7) quiets h >= start or h < end. An unknown
    timezone falls back to UTC rather than guessing — wrong-by-hours beats
    crashed-forever.
    """
    if not isinstance(start, int) or not isinstance(end, int):
        return False
    if isinstance(start, bool) or isinstance(end, bool):
        return False
    if not (0 <= start <= 23 and 0 <= end <= 23) or start == end:
        return False
    tz = timezone.utc
    if isinstance(tz_name, str) and tz_name and ZoneInfo is not None:
        try:
            tz = ZoneInfo(tz_name)
        except Exception:
            tz = timezone.utc
    hour = datetime.fromtimestamp(at_epoch, tz).hour
    if start < end:
        return start <= hour < end
    return hour >= start or hour < end


def board_events(runtime_id: str, tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Notification candidates from one runtime's Kanban board snapshot.

    Dedupe is per (runtime, task) for blocks — one nudge per card, not one per
    poll. A card that re-blocks after being unblocked will not re-notify in
    this v1; the KanbanNotifier thread reply (which does re-notify) still
    covers Slack-born cards.

    Slack-born cards (``session_id`` starting with
    ``KANBAN_NOTIFY_SESSION_PREFIX``) are skipped entirely here: KanbanNotifier
    already threads a reply onto the originating Slack message for those, and
    the two notifiers run independent dedupe ledgers over the same board
    snapshot — without this filter every blocked Slack-born card produced two
    contradictory top-level-vs-threaded messages and burned DAILY_CAP twice.
    """
    base = hub_base()
    link = f"{base}/tasks" if base else None
    events: list[dict[str, Any]] = []
    for task in tasks:
        if task.get("status") != "blocked":
            continue
        session_id = task.get("session_id")
        if isinstance(session_id, str) and session_id.startswith(KANBAN_NOTIFY_SESSION_PREFIX):
            continue
        task_id = str(task.get("task_id") or "")
        title = str(task.get("title") or "").strip() or "(untitled task)"
        if not task_id:
            continue
        events.append({
            "event_kind": "task_blocked_needs_input",
            "title": f"Task blocked: {title}"[:200],
            "body": "Saad needs your input to continue. Reply from the task board to unblock it.",
            # A card born in Hub chat links back to that conversation; anything
            # else keeps the board link.
            "hub_link": hub_conversation_link(session_id) or link,
            "dedupe_key": f"task_blocked:{runtime_id}:{task_id}",
        })
    return events


def run_failure_events(
    runtime_id: str,
    tasks: list[dict[str, Any]],
    latest_runs: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """agent_run_failed candidates from the newest synced run per task."""
    base = hub_base()
    link = f"{base}/tasks" if base else None
    titles = {str(t.get("task_id") or ""): str(t.get("title") or "").strip() for t in tasks}
    sessions = {str(t.get("task_id") or ""): t.get("session_id") for t in tasks}
    events: list[dict[str, Any]] = []
    for task_id, run in latest_runs.items():
        status = str(run.get("status") or "").lower()
        outcome = str(run.get("outcome") or "").lower()
        error = str(run.get("error") or "").strip()
        if status not in FAILED_RUN_MARKERS and outcome not in FAILED_RUN_MARKERS:
            continue
        run_ref = run.get("run_ref")
        if not isinstance(run_ref, int) or isinstance(run_ref, bool):
            continue
        title = titles.get(task_id) or "(untitled task)"
        events.append({
            "event_kind": "agent_run_failed",
            "title": f"Task run failed: {title}"[:200],
            "body": (error or "The run ended with an error. Details are on the task board.")[:600],
            "hub_link": hub_conversation_link(sessions.get(task_id)) or link,
            "dedupe_key": f"run_failed:{runtime_id}:{task_id}:{run_ref}",
        })
    return events


def run_completed_events(
    runtime_id: str,
    tasks: list[dict[str, Any]],
    latest_runs: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """task_run_completed candidates from the newest synced run per task."""
    base = hub_base()
    link = f"{base}/tasks" if base else None
    titles = {str(t.get("task_id") or ""): str(t.get("title") or "").strip() for t in tasks}
    sessions = {str(t.get("task_id") or ""): t.get("session_id") for t in tasks}
    events: list[dict[str, Any]] = []
    for task_id, run in latest_runs.items():
        status = str(run.get("status") or "").lower()
        outcome = str(run.get("outcome") or "").lower()
        if status not in COMPLETED_RUN_MARKERS and outcome not in COMPLETED_RUN_MARKERS:
            continue
        run_ref = run.get("run_ref")
        if not isinstance(run_ref, int) or isinstance(run_ref, bool):
            continue
        title = titles.get(task_id) or "(untitled task)"
        # Slack-born cards get a threaded reply from KanbanNotifier. Hub-born
        # ones had no way home: the notice pointed at the board and the person
        # had to hunt for the conversation that started it.
        conversation_link = hub_conversation_link(sessions.get(task_id))
        events.append({
            "event_kind": "task_run_completed",
            "title": f"Task completed: {title}"[:200],
            "body": (
                "The run finished. Open the conversation you started it from, or the task board."
                if conversation_link
                else "The run finished. The result is waiting on the task board."
            ),
            "hub_link": conversation_link or link,
            "dedupe_key": f"run_done:{runtime_id}:{task_id}:{run_ref}",
        })
    return events


class RoutineOutboxWatcher:
    """agent_run_completed candidates from the host-side cron outbox.

    CronOutputCollector copies each finished scheduled run to
    ``$HERMES_CRON_OUTBOX_DIR/<runtime_id>/<job_id>/<timestamp>.md``. Watching
    that mirror (host filesystem only, no docker) means a routine completion
    is observed on the pass after collection with zero new container traffic.
    Only scheduled, completed executions qualify. Body delivery requires
    explicit opt-in and extracts only the final Response from the audit file.
    """

    def __init__(
        self,
        outbox_root: str | os.PathLike[str] | None = None,
        clock: Any = time.time,
        include_body: bool | None = None,
    ) -> None:
        configured = outbox_root if outbox_root is not None else os.environ.get("HERMES_CRON_OUTBOX_DIR")
        self.outbox_root = Path(configured) if configured else None
        self._clock = clock
        # Explicit override wins (tests); otherwise the env flag decides.
        self._include_body = (
            CRON_OUTBOX_INCLUDE_BODY if include_body is None else include_body
        )
        self._seen: set[str] = set()

    def events(
        self,
        runtime_id: str,
        routine_names: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        if self.outbox_root is None:
            return []
        runtime_dir = self.outbox_root / runtime_id
        if not runtime_dir.is_dir():
            return []
        base = hub_base()
        link = f"{base}/agents" if base else None
        fresh_after = self._clock() - ROUTINE_RUN_FRESH_SECONDS
        try:
            provenance = json.loads((runtime_dir / "run-notifications.json").read_text())
            if not isinstance(provenance, dict): return []
        except (OSError, ValueError):
            return []
        events: list[dict[str, Any]] = []
        try:
            job_dirs = sorted(runtime_dir.iterdir())
        except OSError:
            return []
        for job_dir in job_dirs:
            if not job_dir.is_dir() or not JOB_ID_PATTERN.match(job_dir.name):
                continue
            try:
                run_files = sorted(job_dir.iterdir())
            except OSError:
                continue
            for run_file in run_files:
                if not run_file.is_file() or not RUN_NAME_PATTERN.match(run_file.name):
                    continue
                key = f"routine_run:{runtime_id}:{job_dir.name}:{run_file.name.removesuffix('.md')}"
                if key in self._seen:
                    continue
                try:
                    if run_file.stat().st_mtime < fresh_after:
                        self._seen.add(key)
                        continue
                except OSError:
                    continue
                origin = provenance.get(job_dir.name, {})
                origin = origin.get(run_file.name, {}) if isinstance(origin, dict) else {}
                if not isinstance(origin, dict) or origin.get("source") != "builtin" or origin.get("status") != "completed":
                    continue
                finished = parse_iso_ts(origin.get("finished_at"))
                if "finished_at" in origin and (finished is None or finished < fresh_after or finished > self._clock() + 60):
                    continue
                name = (routine_names or {}).get(job_dir.name) or job_dir.name[:12]
                if self._include_body:
                    events.extend(self._body_events(run_file, name, link, key))
                else:
                    events.append({
                        "event_kind": "agent_run_completed",
                        "title": f"Routine completed: {name}"[:200],
                        "body": "A scheduled run completed. The output is waiting in the Hub.",
                        "hub_link": link,
                        "dedupe_key": key,
                    })
        return events

    def _body_events(
        self,
        run_file: Path,
        name: str,
        link: str | None,
        dedupe_key: str,
    ) -> list[dict[str, Any]]:
        """Read a finished routine's run file and emit one event per chunk.

        Opt-in (HERMES_CRON_OUTBOX_INCLUDE_BODY=1): the digest text itself is
        delivered instead of a link-only notice. A broken, empty or oversized audit file is suppressed; it is never
        forwarded or replaced with a misleading completion notice.
        """
        try:
            with run_file.open(encoding="utf-8", errors="replace") as stream:
                raw = stream.read(CRON_OUTBOX_BODY_MAX_CHARS + 1)
        except OSError:
            return []
        # Scheduler files are audit records, not messages. Never forward their
        # prompt, skill text or metadata, even if a final Response is absent.
        if len(raw) > CRON_OUTBOX_BODY_MAX_CHARS or not raw.startswith("# Cron Job:"):
            return []
        _, separator, response = raw.rpartition("\n## Response\n")
        response = response.strip()
        if not separator or not response or response == "[SILENT]":
            return []
        mrkdwn = markdown_to_mrkdwn(response)
        chunks = chunk_mrkdwn(
            mrkdwn,
            limit=CRON_OUTBOX_CHUNK_CHARS,
            max_chunks=12,
            hub_link=link,
        )
        total = len(chunks)
        events: list[dict[str, Any]] = []
        for index, chunk in enumerate(chunks):
            suffix = f" ({index + 1}/{total})" if total > 1 else ""
            events.append({
                "event_kind": "agent_run_completed",
                "title": f"{name}{suffix}"[:200],
                "body": chunk,
                "hub_link": link,
                "dedupe_key": f"{dedupe_key}:{index}",
            })
        return events


def _default_slack_api(token: str, method: str, payload: dict[str, Any]) -> dict[str, Any]:
    request = urllib.request.Request(
        f"https://slack.com/api/{method}",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json; charset=utf-8",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            body = json.loads(response.read().decode("utf-8", errors="replace") or "{}")
            return body if isinstance(body, dict) else {"ok": False, "error": "invalid_response"}
    except urllib.error.HTTPError as error:
        return {"ok": False, "error": "ratelimited" if error.code == 429 else "slack_http_error"}
    except Exception:
        return {"ok": False, "error": "slack_network_error"}


class PersonalNotifier:
    """The 15-second delivery loop plus the event writers that feed it.

    ``run()`` is called from the worker main loop (off the hot job-claim
    path). Every step is bounded and per-row failures never escape: a broken
    notification must not take down chat.
    """

    def __init__(
        self,
        *,
        clock: Any = time.time,
        monotonic: Any = time.monotonic,
        api: Any = None,
        outbox_watcher: RoutineOutboxWatcher | None = None,
    ) -> None:
        self._clock = clock
        self._monotonic = monotonic
        self._api = api or _default_slack_api
        self._watcher = outbox_watcher or RoutineOutboxWatcher(clock=clock)
        self._last_pass = 0.0
        self._enqueued: set[str] = set()
        self._attempts: dict[str, int] = {}
        # slack_user_id -> DM channel id; conversations.open is idempotent but
        # one round-trip per nudge is a waste.
        self._channel_cache: dict[str, str] = {}
        # user_id -> sends delivered so far THIS pass. `sent_last_day` on each
        # claimed row is a snapshot taken once at claim time (a 24h COUNT in
        # claim_personal_notifications) — it never sees sends made earlier in
        # the same batch, so without this a single pass could deliver up to
        # CLAIM_LIMIT (20) DMs to one user against a DAILY_CAP of 10. Reset at
        # the top of every run() pass; the DB-side count already reflects
        # prior passes by the time the next claim happens.
        self._sent_this_pass: dict[str, int] = {}

    def due(self) -> bool:
        return self._monotonic() - self._last_pass >= DELIVERY_INTERVAL_SECONDS

    # ── writers ────────────────────────────────────────────────────────────

    def collect_events(
        self,
        targets: Any,
        boards: dict[str, list[dict[str, Any]]],
        latest_runs: dict[str, dict[str, dict[str, Any]]],
        routine_names: dict[str, dict[str, str]],
    ) -> list[tuple[str, dict[str, Any]]]:
        """(runtime_id, event) candidates across every personal runtime."""
        out: list[tuple[str, dict[str, Any]]] = []
        for target in targets:
            if getattr(target, "workspace_mode", None) != "personal":
                continue
            runtime_id = target.runtime_id
            tasks = boards.get(runtime_id) or []
            for event in board_events(runtime_id, tasks):
                out.append((runtime_id, event))
            for event in run_failure_events(runtime_id, tasks, latest_runs.get(runtime_id) or {}):
                out.append((runtime_id, event))
            for event in run_completed_events(runtime_id, tasks, latest_runs.get(runtime_id) or {}):
                out.append((runtime_id, event))
            for event in self._watcher.events(runtime_id, routine_names.get(runtime_id)):
                out.append((runtime_id, event))
        return out

    def enqueue_all(self, bridge: Any, events: list[tuple[str, dict[str, Any]]]) -> int:
        enqueued = 0
        for runtime_id, event in events:
            key = event["dedupe_key"]
            if key in self._enqueued:
                continue
            try:
                bridge.enqueue_personal_notification(runtime_id, event)
                self._enqueued.add(key)
                enqueued += 1
            except BaseException as error:
                print(
                    f"notification_enqueue_failed runtime={runtime_id[:8]} "
                    f"kind={event['event_kind']} type={type(error).__name__}",
                    flush=True,
                )
        return enqueued

    # ── delivery ───────────────────────────────────────────────────────────

    @staticmethod
    def compose(title: str, body: str, hub_link: str | None) -> str:
        text = f"🔔 *{title}*"
        if body:
            text += f"\n{body}"
        if hub_link:
            text += f"\n<{hub_link}|Open in the Hub>"
        return text[:12000]

    def deliver_one(self, bridge: Any, row: dict[str, Any]) -> str:
        """Deliver one claimed row. Returns the outcome for logging/tests.

        Outcomes: sent | suppressed:<code> | failed:<code> | deferred (left
        pending — quiet hours or a transient Slack error with retries left).
        """
        notification_id = str(row.get("notification_id") or "")
        if not notification_id:
            return "failed:invalid_row"

        def finish(status: str, code: str | None = None) -> str:
            bridge.finish_personal_notification(notification_id, status, code)
            self._attempts.pop(notification_id, None)
            return f"{status}:{code}" if code else status

        created = parse_iso_ts(row.get("created_at"))
        if created is not None and self._clock() - created > PENDING_MAX_AGE_SECONDS:
            return finish("suppressed", "expired")

        kind = str(row.get("event_kind") or "")
        # Old queue rows may already contain raw audit records, including
        # fragments whose Prompt heading was cut off. Do not replay any of
        # that legacy routine format after upgrading the producer.
        if kind == "agent_run_completed" and str(row.get("title") or "").startswith(("Routine finished:", "Routine completed:")):
            return finish("suppressed", "legacy_routine_payload")
        rule_enabled = row.get("rule_enabled")
        if rule_enabled is False or (rule_enabled is None and kind not in DEFAULT_ENABLED_KINDS):
            return finish("suppressed", "rule_disabled")

        if in_quiet_hours(
            row.get("quiet_hours_start"), row.get("quiet_hours_end"),
            row.get("rule_timezone"), self._clock(),
        ):
            # Deferred, not suppressed: the row stays pending and delivers
            # after the window ends (the 2-minute claim lease re-offers it).
            return "deferred"

        token = os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "").strip()
        if not token:
            return finish("suppressed", "slack_not_configured")
        slack_user = str(row.get("slack_user_id") or "")
        if not slack_user:
            return finish("suppressed", "slack_not_linked")
        configured_team = os.environ.get("MY_SAAD_SLACK_TEAM_ID", "").strip()
        if configured_team and str(row.get("slack_team_id") or "") != configured_team:
            return finish("suppressed", "wrong_workspace")

        user_id = str(row.get("user_id") or "")
        sent_last_day = row.get("sent_last_day")
        already_sent = sent_last_day if isinstance(sent_last_day, int) else 0
        sent_this_pass = self._sent_this_pass.get(user_id, 0)
        if already_sent + sent_this_pass >= DAILY_CAP:
            return finish("suppressed", "daily_cap")

        channel = self._channel_cache.get(slack_user)
        if not channel:
            opened = self._api(token, "conversations.open", {"users": slack_user})
            channel_id = (opened.get("channel") or {}).get("id") if opened.get("ok") is True else None
            if not (isinstance(channel_id, str) and channel_id):
                return self._retry_or_fail(
                    bridge, notification_id,
                    str(opened.get("error") or "dm_open_failed"),
                )
            channel = channel_id
            self._channel_cache[slack_user] = channel
        payload: dict[str, Any] = {
            "channel": channel,
            # Top-level by design — see the module docstring.
            "text": self.compose(
                str(row.get("title") or ""), str(row.get("body") or ""),
                row.get("hub_link") if isinstance(row.get("hub_link"), str) else None,
            ),
        }
        display_name = None
        try:
            display_name = bridge.personal_agent_display_name(str(row.get("user_id") or ""))
        except BaseException:
            display_name = None
        if display_name:
            payload["username"] = display_name
        posted = self._api(token, "chat.postMessage", payload)
        if posted.get("ok") is True:
            self._sent_this_pass[user_id] = sent_this_pass + 1
            return finish("sent")
        error_code = str(posted.get("error") or "slack_delivery_failed")
        if error_code == "channel_not_found":
            # The cached DM may be stale; re-open next attempt.
            self._channel_cache.pop(slack_user, None)
        return self._retry_or_fail(bridge, notification_id, error_code)

    def _retry_or_fail(self, bridge: Any, notification_id: str, error_code: str) -> str:
        safe = error_code if re.fullmatch(r"[a-z0-9_]{1,80}", error_code) else "slack_delivery_failed"
        attempts = self._attempts.get(notification_id, 0) + 1
        self._attempts[notification_id] = attempts
        if safe in SLACK_PERMANENT_ERRORS or attempts >= MAX_DELIVERY_ATTEMPTS:
            bridge.finish_personal_notification(notification_id, "failed", safe)
            self._attempts.pop(notification_id, None)
            return f"failed:{safe}"
        return "deferred"

    def run(
        self,
        bridge: Any,
        targets: Any,
        boards: dict[str, list[dict[str, Any]]],
        latest_runs: dict[str, dict[str, dict[str, Any]]] | None = None,
        routine_names: dict[str, dict[str, str]] | None = None,
    ) -> int:
        """One full pass: enqueue observed events, then drain the outbox."""
        self._last_pass = self._monotonic()
        self._sent_this_pass = {}
        delivered = 0
        try:
            events = self.collect_events(targets, boards, latest_runs or {}, routine_names or {})
            self.enqueue_all(bridge, events)
        except BaseException as error:
            print(f"notification_collect_failed type={type(error).__name__}", flush=True)
        try:
            rows = bridge.claim_personal_notifications(CLAIM_LIMIT)
        except BaseException as error:
            print(f"notification_claim_failed type={type(error).__name__}", flush=True)
            return 0
        for row in rows:
            if not isinstance(row, dict):
                continue
            try:
                outcome = self.deliver_one(bridge, row)
            except BaseException as error:
                print(
                    f"notification_deliver_failed id={str(row.get('notification_id'))[:8]} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
                continue
            if outcome == "sent":
                delivered += 1
        return delivered
