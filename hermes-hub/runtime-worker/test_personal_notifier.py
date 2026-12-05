"""Unified notification rail: event writers, rules/quiet-hours, delivery loop.

Everything runs against fakes — a fake bridge records RPC traffic, a fake
Slack API records open→post sequencing — because the failure modes that
matter here (double-sends, quiet-hours math, cap enforcement, unlinked
users) are all decision logic, not transport.
"""

from __future__ import annotations

import os
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import personal_notifier
from personal_notifier import (
    DAILY_CAP,
    FAILED_RUN_MARKERS,
    KANBAN_NOTIFY_SESSION_PREFIX,
    PersonalNotifier,
    RoutineOutboxWatcher,
    board_events,
    in_quiet_hours,
    run_completed_events,
    run_failure_events,
)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
USER_ID = "22222222-2222-4222-8222-222222222222"

# 2026-08-07 12:00:00 UTC — midday, comfortably outside any night window.
NOON = 1_786_104_000.0


class FakeTarget:
    def __init__(self, runtime_id: str = RUNTIME_ID, workspace_mode: str = "personal") -> None:
        self.runtime_id = runtime_id
        self.workspace_mode = workspace_mode
        self.container_ref = "hermes-test"


class FakeBridge:
    def __init__(self) -> None:
        self.enqueued: list[tuple[str, dict]] = []
        self.finished: list[tuple[str, str, str | None]] = []
        self.claim_rows: list[dict] = []
        self.display_name: str | None = None
        self.enqueue_error: BaseException | None = None

    def enqueue_personal_notification(self, runtime_id: str, event: dict) -> str | None:
        if self.enqueue_error is not None:
            raise self.enqueue_error
        self.enqueued.append((runtime_id, event))
        return "id"

    def claim_personal_notifications(self, limit: int) -> list[dict]:
        return self.claim_rows

    def finish_personal_notification(self, notification_id: str, status: str, error_code=None) -> None:
        self.finished.append((notification_id, status, error_code))

    def personal_agent_display_name(self, user_id: str) -> str | None:
        return self.display_name


class FakeSlack:
    """Records calls; programmable per-method responses."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.responses: dict[str, list[dict] | dict] = {}

    def __call__(self, token: str, method: str, payload: dict) -> dict:
        self.calls.append((method, payload))
        response = self.responses.get(method)
        if isinstance(response, list):
            return response.pop(0) if response else {"ok": False, "error": "exhausted"}
        if isinstance(response, dict):
            return response
        if method == "conversations.open":
            return {"ok": True, "channel": {"id": "D0AAAA"}}
        return {"ok": True, "ts": "123.456"}


def claim_row(**overrides) -> dict:
    row = {
        "notification_id": "33333333-3333-4333-8333-333333333333",
        "user_id": USER_ID,
        "event_kind": "task_blocked_needs_input",
        "title": "Task blocked: quarterly report",
        "body": "Saad needs your input.",
        "hub_link": "https://hub.example/tasks",
        "created_at": "2026-08-07T11:59:00Z",
        "rule_enabled": None,
        "quiet_hours_start": None,
        "quiet_hours_end": None,
        "rule_timezone": None,
        "slack_team_id": "T0AAAA",
        "slack_user_id": "U0AAAA",
        "sent_last_day": 0,
    }
    row.update(overrides)
    return row


def notifier(api: FakeSlack | None = None, clock=lambda: NOON) -> PersonalNotifier:
    return PersonalNotifier(
        clock=clock,
        monotonic=time.monotonic,
        api=api or FakeSlack(),
        outbox_watcher=RoutineOutboxWatcher(outbox_root="/nonexistent", clock=clock),
    )


class QuietHoursTests(unittest.TestCase):
    """Table-driven local-clock math; NOON is 12:00 UTC."""

    def test_matrix(self) -> None:
        cases = [
            # (start, end, tz, expected) at 12:00 UTC
            (None, None, None, False),
            (22, 7, "UTC", False),          # midday is outside a night window
            (9, 17, "UTC", True),           # inside a working-hours window
            (12, 13, "UTC", True),          # boundary: start hour is quiet
            (11, 12, "UTC", False),         # boundary: end hour is loud again
            (22, 7, "Asia/Shanghai", False),  # 20:00 local — before 22
            (19, 23, "Asia/Shanghai", True),  # 20:00 local — inside
            (8, 8, "UTC", False),           # zero-length window means none
            (9, 17, "Not/AZone", True),     # bad tz falls back to UTC
            ("9", 17, "UTC", False),        # non-int start disables the window
            (True, 7, "UTC", False),        # bools are not hours
        ]
        for start, end, tz, expected in cases:
            with self.subTest(start=start, end=end, tz=tz):
                self.assertIs(in_quiet_hours(start, end, tz, NOON), expected)

    def test_wrapping_window_is_quiet_at_night(self) -> None:
        at_2am = NOON - 10 * 3600  # 02:00 UTC same day
        self.assertTrue(in_quiet_hours(22, 7, "UTC", at_2am))


class EventWriterTests(unittest.TestCase):
    def test_blocked_task_becomes_one_deduped_event(self) -> None:
        tasks = [
            {"task_id": "t1", "title": "Ship the report", "status": "blocked"},
            {"task_id": "t2", "title": "Running fine", "status": "running"},
        ]
        events = board_events(RUNTIME_ID, tasks)
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual(event["event_kind"], "task_blocked_needs_input")
        self.assertEqual(event["dedupe_key"], f"task_blocked:{RUNTIME_ID}:t1")
        self.assertIn("Ship the report", event["title"])

    def test_slack_born_blocked_card_is_not_double_emitted(self) -> None:
        # KanbanNotifier (hermes_runtime_worker.py) already threads a reply
        # onto the originating Slack message for cards it owns — a blocked
        # card from a Slack turn must not also get a PersonalNotifier DM,
        # or every block produces two contradictory messages. See S4.
        tasks = [
            {
                "task_id": "t1",
                "title": "Slack-born blocked task",
                "status": "blocked",
                "session_id": f"{KANBAN_NOTIFY_SESSION_PREFIX}abc123",
            },
            {
                "task_id": "t2",
                "title": "Hub-born blocked task",
                "status": "blocked",
                "session_id": "hub-session-xyz",
            },
            {
                "task_id": "t3",
                "title": "No session at all",
                "status": "blocked",
            },
        ]
        events = board_events(RUNTIME_ID, tasks)
        dedupe_keys = {event["dedupe_key"] for event in events}
        self.assertEqual(
            dedupe_keys,
            {f"task_blocked:{RUNTIME_ID}:t2", f"task_blocked:{RUNTIME_ID}:t3"},
        )

    def test_failed_run_event_carries_run_ref_in_dedupe(self) -> None:
        tasks = [{"task_id": "t1", "title": "Digest", "status": "todo"}]
        latest = {"t1": {"run_ref": 7, "status": "failed", "outcome": None, "error": "boom"}}
        events = run_failure_events(RUNTIME_ID, tasks, latest)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["event_kind"], "agent_run_failed")
        self.assertEqual(events[0]["dedupe_key"], f"run_failed:{RUNTIME_ID}:t1:7")
        self.assertIn("boom", events[0]["body"])

    def test_crashed_and_gave_up_runs_are_failure_events(self) -> None:
        # 2026-08-08 regression: a blocked card with runs `crashed` (PID died)
        # and `gave_up` (iteration budget) produced zero notifications because
        # neither outcome was in the failure markers.
        for marker in ("crashed", "gave_up", "spawn_failed", "timed_out", "cancelled"):
            self.assertIn(marker, FAILED_RUN_MARKERS)
        latest = {
            "t1": {"run_ref": 28, "status": "crashed", "outcome": "crashed", "error": "pid 8392 not alive"},
            "t2": {"run_ref": 29, "status": "blocked", "outcome": "gave_up", "error": "Iteration budget exhausted"},
        }
        events = run_failure_events(RUNTIME_ID, [{"task_id": "t1", "title": "A"}, {"task_id": "t2", "title": "B"}], latest)
        self.assertEqual(len(events), 2)
        self.assertIn("pid 8392 not alive", events[0]["body"])
        self.assertIn("Iteration budget exhausted", events[1]["body"])

    def test_successful_run_is_silent(self) -> None:
        latest = {"t1": {"run_ref": 7, "status": "completed", "outcome": "ok", "error": None}}
        self.assertEqual(run_failure_events(RUNTIME_ID, [], latest), [])

    def test_enqueue_is_in_process_deduped_across_passes(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        boards = {RUNTIME_ID: [{"task_id": "t1", "title": "X", "status": "blocked"}]}
        rail.run(bridge, [FakeTarget()], boards)
        rail.run(bridge, [FakeTarget()], boards)
        self.assertEqual(len(bridge.enqueued), 1)

    def test_enqueue_failure_does_not_poison_the_pass(self) -> None:
        bridge = FakeBridge()
        bridge.enqueue_error = RuntimeError("db down")
        rail = notifier()
        boards = {RUNTIME_ID: [{"task_id": "t1", "title": "X", "status": "blocked"}]}
        rail.run(bridge, [FakeTarget()], boards)  # must not raise
        self.assertEqual(bridge.enqueued, [])
        # And the key was not burned: a later pass retries the enqueue.
        bridge.enqueue_error = None
        rail.run(bridge, [FakeTarget()], boards)
        self.assertEqual(len(bridge.enqueued), 1)

    def test_company_runtime_is_ignored(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        boards = {RUNTIME_ID: [{"task_id": "t1", "title": "X", "status": "blocked"}]}
        rail.run(bridge, [FakeTarget(workspace_mode="company")], boards)
        self.assertEqual(bridge.enqueued, [])


class RoutineOutboxWatcherTests(unittest.TestCase):
    def test_fresh_run_file_can_be_reoffered_until_durably_enqueued(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            job_dir = Path(root) / RUNTIME_ID / "abc123def456"
            job_dir.mkdir(parents=True)
            (job_dir / "2026-08-07_11-30-00.md").write_text("RUN_BODY_SECRET", encoding="utf-8")
            (job_dir.parent / "run-notifications.json").write_text(json.dumps({job_dir.name: {"2026-08-07_11-30-00.md": {"source": "builtin", "status": "completed"}}}))
            watcher = RoutineOutboxWatcher(outbox_root=root, clock=time.time, include_body=False)
            events = watcher.events(RUNTIME_ID, {"abc123def456": "Morning digest"})
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["event_kind"], "agent_run_completed")
            self.assertIn("Morning digest", events[0]["title"])
            # The body never carries run output — it stays on the host.
            self.assertNotIn("RUN_BODY_SECRET", events[0]["title"] + events[0]["body"])
            self.assertEqual(len(watcher.events(RUNTIME_ID, {})), 1)

    def test_include_body_delivers_the_digest_text_in_chunks(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            job_dir = Path(root) / RUNTIME_ID / "abc123def456"
            job_dir.mkdir(parents=True)
            body = "\n".join(
                f"## Section {i}\n" + ("x" * 40) for i in range(500)
            )
            (job_dir / "2026-08-07_11-30-00.md").write_text("# Cron Job: Test\n\n## Prompt\nprivate\n\n## Response\n\n" + body, encoding="utf-8")
            (job_dir.parent / "run-notifications.json").write_text(json.dumps({job_dir.name: {"2026-08-07_11-30-00.md": {"source": "builtin", "status": "completed"}}}))
            watcher = RoutineOutboxWatcher(
                outbox_root=root, clock=time.time, include_body=True
            )
            events = watcher.events(RUNTIME_ID, {"abc123def456": "Morning digest"})
            self.assertGreater(len(events), 1, "a long digest must be chunked")
            joined = "".join(event["body"] for event in events)
            self.assertIn("Section 0", joined)
            self.assertIn("Section 499", joined)
            for event in events:
                self.assertLessEqual(len(event["title"]) + len(event["body"]), 20000)
            keys = [event["dedupe_key"] for event in events]
            self.assertEqual(len(keys), len(set(keys)), "chunks need unique dedupe keys")
            self.assertIn("(1/", events[0]["title"])

    def test_include_body_suppresses_an_empty_run_file(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            job_dir = Path(root) / RUNTIME_ID / "abc123def456"
            job_dir.mkdir(parents=True)
            (job_dir / "2026-08-07_11-30-00.md").write_text("   \n", encoding="utf-8")
            (job_dir.parent / "run-notifications.json").write_text(json.dumps({job_dir.name: {"2026-08-07_11-30-00.md": {"source": "builtin", "status": "completed"}}}))
            watcher = RoutineOutboxWatcher(
                outbox_root=root, clock=time.time, include_body=True
            )
            events = watcher.events(RUNTIME_ID, {"abc123def456": "Morning digest"})
            self.assertEqual(events, [])

    def test_stale_and_malformed_entries_are_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            job_dir = Path(root) / RUNTIME_ID / "abc123def456"
            job_dir.mkdir(parents=True)
            stale = job_dir / "2026-08-01_00-00-00.md"
            stale.write_text("old", encoding="utf-8")
            far_future = time.time() + personal_notifier.ROUTINE_RUN_FRESH_SECONDS * 2
            (job_dir.parent / "run-notifications.json").write_text(json.dumps({job_dir.name: {"2026-08-07_11-30-00.md": {"source": "builtin", "status": "completed"}}}))
            watcher = RoutineOutboxWatcher(outbox_root=root, clock=lambda: far_future)
            (job_dir / "notes.txt").write_text("not a run", encoding="utf-8")
            bad_dir = Path(root) / RUNTIME_ID / "NOT-A-JOB!"
            bad_dir.mkdir()
            self.assertEqual(watcher.events(RUNTIME_ID, {}), [])

    def test_unconfigured_watcher_is_silent(self) -> None:
        watcher = RoutineOutboxWatcher(outbox_root=None)
        self.assertEqual(watcher.events(RUNTIME_ID, {}), [])


class RoutineDigestSafetyTests(unittest.TestCase):
    def test_freshly_mirrored_old_execution_is_not_replayed(self):
        with tempfile.TemporaryDirectory() as root:
            d = Path(root) / RUNTIME_ID; p = d / "abc123def456" / "2026-08-07_11-30-00.md"
            p.parent.mkdir(parents=True); p.write_text("# Cron Job: Test\n\n## Response\n\nold brief")
            (d / "run-notifications.json").write_text(json.dumps({"abc123def456": {p.name: {"source": "builtin", "status": "completed", "finished_at": "2020-01-01T00:00:00Z"}}}))
            self.assertEqual(RoutineOutboxWatcher(root, include_body=True).events(RUNTIME_ID), [])


    def test_failed_enqueue_is_retried_without_process_restart(self):
        with tempfile.TemporaryDirectory() as root:
            d = Path(root) / RUNTIME_ID; p = d / "abc123def456" / "2026-08-07_11-30-00.md"
            p.parent.mkdir(parents=True); p.write_text("# Cron Job: Test\n\n## Response\n\nfinal brief")
            (d / "run-notifications.json").write_text(json.dumps({"abc123def456": {p.name: {"source": "builtin", "status": "completed"}}}))
            rail = PersonalNotifier(outbox_watcher=RoutineOutboxWatcher(root, include_body=True))
            bridge = FakeBridge(); bridge.enqueue_error = RuntimeError("temporary")
            rail.run(bridge, [FakeTarget()], {})
            self.assertEqual(bridge.enqueued, [])
            bridge.enqueue_error = None
            rail.run(bridge, [FakeTarget()], {})
            self.assertEqual(len(bridge.enqueued), 1)
            rail.run(bridge, [FakeTarget()], {})
            self.assertEqual(len(bridge.enqueued), 1)


    def test_manual_verification_and_unknown_origin_are_not_notified(self):
        for metadata in [{}, {"source": "direct", "status": "completed"}]:
            with tempfile.TemporaryDirectory() as root:
                d = Path(root) / RUNTIME_ID; p = d / "abc123def456" / "2026-08-07_11-30-00.md"
                p.parent.mkdir(parents=True); p.write_text("# Cron Job: Test\n\n## Response\n\nfinal brief")
                (d / "run-notifications.json").write_text(__import__("json").dumps({"abc123def456": {p.name: metadata}}))
                self.assertEqual(RoutineOutboxWatcher(root, include_body=True).events(RUNTIME_ID), [])


    def events_for(self, body):
        with tempfile.TemporaryDirectory() as root:
            p = Path(root) / RUNTIME_ID / "abc123def456" / "2026-08-07_11-30-00.md"
            p.parent.mkdir(parents=True)
            p.write_text(body)
            (p.parent.parent / "run-notifications.json").write_text(json.dumps({p.parent.name: {p.name: {"source": "builtin", "status": "completed"}}}))
            return RoutineOutboxWatcher(root, include_body=True).events(RUNTIME_ID, {"abc123def456": "Daily brief"})

    def test_only_final_response_leaves_the_host(self):
        events = self.events_for("# Cron Job: Test\n\n**Job ID:** abc123def456\n\n## Prompt\n\nPRIVATE_INSTRUCTIONS\n\n## Response\n\nActual final brief.")
        self.assertEqual([e["body"] for e in events], ["Actual final brief."])
        self.assertEqual(events[0]["title"], "Daily brief")

    def test_missing_response_and_silent_produce_no_notification(self):
        for text in ["# Cron Job: Test\n## Prompt\nsecret", "", "# Cron Job: Test\n\n## Prompt\nx\n\n## Response\n\n[SILENT]"]:
            with self.subTest(text=text): self.assertEqual(self.events_for(text), [])

    def test_legacy_queued_wrapper_is_suppressed_before_slack(self):
        api = FakeSlack(); bridge = FakeBridge(); rail = notifier(api)
        row = claim_row(event_kind="agent_run_completed", title="Routine finished: Daily brief", body="old prompt fragment")
        self.assertEqual(rail.deliver_one(bridge, row), "suppressed:legacy_routine_payload")
        self.assertEqual(api.calls, [])


class DeliveryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.env = mock.patch.dict(
            "os.environ",
            {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test", "MY_SAAD_SLACK_TEAM_ID": "T0AAAA"},
        )
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_open_then_post_sequencing_and_no_thread_ts(self) -> None:
        api = FakeSlack()
        bridge = FakeBridge()
        bridge.display_name = "Saadette"
        rail = notifier(api)
        outcome = rail.deliver_one(bridge, claim_row())
        self.assertEqual(outcome, "sent")
        self.assertEqual([method for method, _ in api.calls], ["conversations.open", "chat.postMessage"])
        open_payload = api.calls[0][1]
        self.assertEqual(open_payload, {"users": "U0AAAA"})
        post_payload = api.calls[1][1]
        self.assertEqual(post_payload["channel"], "D0AAAA")
        self.assertNotIn("thread_ts", post_payload)  # top-level by design
        self.assertEqual(post_payload["username"], "Saadette")
        self.assertIn("Task blocked: quarterly report", post_payload["text"])
        self.assertIn("<https://hub.example/tasks|Open in the Hub>", post_payload["text"])
        self.assertEqual(bridge.finished, [(claim_row()["notification_id"], "sent", None)])

    def test_channel_cache_skips_reopen(self) -> None:
        api = FakeSlack()
        bridge = FakeBridge()
        rail = notifier(api)
        rail.deliver_one(bridge, claim_row())
        rail.deliver_one(bridge, claim_row(notification_id="44444444-4444-4444-8444-444444444444"))
        opens = [method for method, _ in api.calls if method == "conversations.open"]
        self.assertEqual(len(opens), 1)

    def test_default_rules_send_opt_in_kinds(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        outcome = rail.deliver_one(bridge, claim_row(event_kind="agent_run_completed"))
        self.assertEqual(outcome, "sent")

    def test_explicit_rule_row_beats_the_default(self) -> None:
        api = FakeSlack()
        bridge = FakeBridge()
        rail = notifier(api)
        outcome = rail.deliver_one(bridge, claim_row(event_kind="agent_run_completed", rule_enabled=True))
        self.assertEqual(outcome, "sent")
        outcome = rail.deliver_one(
            bridge,
            claim_row(
                notification_id="44444444-4444-4444-8444-444444444444",
                rule_enabled=False,
            ),
        )
        self.assertEqual(outcome, "suppressed:rule_disabled")

    def test_quiet_hours_defer_without_finishing(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        outcome = rail.deliver_one(
            bridge,
            claim_row(quiet_hours_start=9, quiet_hours_end=17, rule_timezone="UTC"),
        )
        self.assertEqual(outcome, "deferred")
        self.assertEqual(bridge.finished, [])

    def test_unlinked_user_is_suppressed_with_slack_not_linked(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        outcome = rail.deliver_one(bridge, claim_row(slack_user_id=None))
        self.assertEqual(outcome, "suppressed:slack_not_linked")

    def test_foreign_workspace_is_suppressed(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        outcome = rail.deliver_one(bridge, claim_row(slack_team_id="TEVIL"))
        self.assertEqual(outcome, "suppressed:wrong_workspace")

    def test_daily_cap_suppresses(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        outcome = rail.deliver_one(bridge, claim_row(sent_last_day=DAILY_CAP))
        self.assertEqual(outcome, "suppressed:daily_cap")

    def test_daily_cap_enforced_across_a_single_pass_batch(self) -> None:
        # L6 regression: `sent_last_day` is a snapshot taken once at claim
        # time (a 24h COUNT in claim_personal_notifications) and never sees
        # sends made earlier in the SAME batch. Without an in-process
        # per-user counter, one pass could deliver up to CLAIM_LIMIT (20)
        # DMs to a single user regardless of DAILY_CAP.
        api = FakeSlack()
        bridge = FakeBridge()
        bridge.claim_rows = [
            claim_row(notification_id=f"notif-{i}", sent_last_day=DAILY_CAP - 2)
            for i in range(5)
        ]
        rail = notifier(api)
        delivered = rail.run(bridge, [], {})
        self.assertEqual(delivered, 2)  # only the remaining 2 of budget
        suppressed_daily_cap = [
            notification_id for notification_id, status, code in bridge.finished
            if status == "suppressed" and code == "daily_cap"
        ]
        self.assertEqual(len(suppressed_daily_cap), 3)

    def test_sent_this_pass_counter_resets_between_passes(self) -> None:
        api = FakeSlack()
        bridge = FakeBridge()
        bridge.claim_rows = [claim_row(notification_id="notif-a", sent_last_day=DAILY_CAP - 1)]
        rail = notifier(api)
        self.assertEqual(rail.run(bridge, [], {}), 1)  # fills the last slot
        # A later pass re-derives sent_last_day fresh from the DB (now at
        # cap) — the in-process counter from the previous pass must not
        # leak forward and compound the suppression.
        bridge.claim_rows = [claim_row(notification_id="notif-b", sent_last_day=DAILY_CAP)]
        outcome_row = bridge.claim_rows[0]
        self.assertEqual(rail.deliver_one(bridge, outcome_row), "suppressed:daily_cap")

    def test_stale_pending_row_expires(self) -> None:
        bridge = FakeBridge()
        rail = notifier()
        outcome = rail.deliver_one(bridge, claim_row(created_at="2026-08-01T00:00:00Z"))
        self.assertEqual(outcome, "suppressed:expired")

    def test_permanent_slack_error_fails_immediately(self) -> None:
        api = FakeSlack()
        api.responses["conversations.open"] = {"ok": False, "error": "users_not_found"}
        bridge = FakeBridge()
        rail = notifier(api)
        outcome = rail.deliver_one(bridge, claim_row())
        self.assertEqual(outcome, "failed:users_not_found")

    def test_transient_error_defers_then_fails_after_budget(self) -> None:
        api = FakeSlack()
        api.responses["chat.postMessage"] = {"ok": False, "error": "ratelimited"}
        bridge = FakeBridge()
        rail = notifier(api)
        row = claim_row()
        self.assertEqual(rail.deliver_one(bridge, row), "deferred")
        self.assertEqual(rail.deliver_one(bridge, row), "deferred")
        self.assertEqual(rail.deliver_one(bridge, row), "failed:ratelimited")
        self.assertEqual(bridge.finished[-1][1], "failed")

    def test_missing_token_suppresses_as_not_configured(self) -> None:
        with mock.patch.dict("os.environ", {"MY_SAAD_SLACK_BOT_TOKEN": ""}):
            bridge = FakeBridge()
            rail = notifier()
            outcome = rail.deliver_one(bridge, claim_row())
        self.assertEqual(outcome, "suppressed:slack_not_configured")

    def test_run_claims_and_counts_sent(self) -> None:
        api = FakeSlack()
        bridge = FakeBridge()
        bridge.claim_rows = [claim_row()]
        rail = notifier(api)
        delivered = rail.run(bridge, [], {})
        self.assertEqual(delivered, 1)

    def test_claim_failure_returns_zero_without_raising(self) -> None:
        class ExplodingBridge(FakeBridge):
            def claim_personal_notifications(self, limit: int) -> list[dict]:
                raise RuntimeError("supabase down")

        rail = notifier()
        self.assertEqual(rail.run(ExplodingBridge(), [], {}), 0)


class HubConversationLinkTests(unittest.TestCase):
    """A Hub-born card sends the person back to the conversation it came from.

    Slack-born cards already get a threaded reply from KanbanNotifier. Hub-born
    ones only ever pointed at /tasks, so finding the conversation that started
    the work was manual.
    """

    HUB_SESSION = "hub_personal_0123456789abcdef_conv-42"
    BASE = "https://hub.example"

    def _completed(self, session_id: object) -> dict:
        tasks = [{"task_id": "t1", "title": "Ship the report", "session_id": session_id}]
        runs = {"t1": {"status": "completed", "run_ref": 7}}
        with mock.patch.dict(os.environ, {"HERMES_HUB_BASE_URL": self.BASE}, clear=False):
            events = run_completed_events(RUNTIME_ID, tasks, runs)
        self.assertEqual(len(events), 1)
        return events[0]

    def test_hub_born_completion_links_to_its_conversation(self) -> None:
        event = self._completed(self.HUB_SESSION)
        self.assertEqual(
            event["hub_link"],
            f"{self.BASE}/home?workspace=personal&conversation=conv-42",
        )
        self.assertIn("conversation", event["body"])

    def test_a_slack_born_completion_still_points_at_the_board(self) -> None:
        event = self._completed(f"{KANBAN_NOTIFY_SESSION_PREFIX}abc123")
        self.assertEqual(event["hub_link"], f"{self.BASE}/tasks")

    def test_an_unknown_session_shape_falls_back_to_the_board(self) -> None:
        for session in (None, "", "garbage", "hub_personal_nothash", 12345):
            with self.subTest(session=session):
                self.assertEqual(self._completed(session)["hub_link"], f"{self.BASE}/tasks")

    def test_a_hostile_conversation_id_is_refused(self) -> None:
        # The board reports the session id; a value carrying a path or query
        # must never be pasted into a link.
        event = self._completed("hub_personal_0123456789abcdef_../../evil?x=1")
        self.assertEqual(event["hub_link"], f"{self.BASE}/tasks")

    def test_failures_and_blocks_use_the_same_link(self) -> None:
        tasks = [{"task_id": "t1", "title": "Ship it", "session_id": self.HUB_SESSION, "status": "blocked"}]
        with mock.patch.dict(os.environ, {"HERMES_HUB_BASE_URL": self.BASE}, clear=False):
            failed = run_failure_events(RUNTIME_ID, tasks, {"t1": {"status": "failed", "run_ref": 3}})
            blocked = board_events(RUNTIME_ID, tasks)
        expected = f"{self.BASE}/home?workspace=personal&conversation=conv-42"
        self.assertEqual(failed[0]["hub_link"], expected)
        self.assertEqual(blocked[0]["hub_link"], expected)


if __name__ == "__main__":
    unittest.main()
