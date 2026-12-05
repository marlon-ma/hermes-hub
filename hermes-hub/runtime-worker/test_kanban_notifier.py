from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_notifier_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
USER_ID = "22222222-2222-4222-8222-222222222222"
SLACK_SESSION = "slack_personal_ab12cd34ef56"
NOW = 1_754_400_000.0


def _target(workspace_mode: str = "personal"):
    return WORKER.RuntimeTarget(
        RUNTIME_ID,
        {
            "api_key": "test-key",
            "base_url": "http://127.0.0.1:9201",
            "container_ref": "hermes-marlon-personal",
            "profile": "default",
            "workspace_mode": workspace_mode,
        },
    )


def _task(**overrides):
    """Shaped like KanbanSync._normalize output (the unstripped in-memory board)."""
    task = {
        "assignee": "library",
        "completed_at": WORKER.KanbanSync._epoch_to_iso(NOW - 120),
        "priority": 0,
        "result": "Summary: the blog argues X, Y, Z.",
        "session_id": SLACK_SESSION,
        "started_at": WORKER.KanbanSync._epoch_to_iso(NOW - 600),
        "task_created_at": WORKER.KanbanSync._epoch_to_iso(NOW - 700),
        "task_id": "t_ab12cd",
        "title": "Summarize the blog link",
        "status": "done",
    }
    task.update(overrides)
    return task


def _claimed_row(**overrides):
    row = {
        "notification_id": "33333333-3333-4333-8333-333333333333",
        "task_id": "t_ab12cd",
        "kind": "done",
        "slack_team_id": "T00000000",
        "slack_channel_id": "D0900000000",
        "slack_thread_ts": "1754400000.000100",
        "user_id": USER_ID,
    }
    row.update(overrides)
    return row


def _notifier():
    return WORKER.KanbanNotifier(clock=lambda: NOW)


class CandidateSelectionTests(unittest.TestCase):
    def test_done_card_with_slack_session_is_a_candidate(self) -> None:
        candidates = _notifier()._candidates([_task()])
        self.assertEqual(
            candidates,
            [{"task_id": "t_ab12cd", "kind": "done", "session_id": SLACK_SESSION}],
        )

    def test_blocked_card_is_a_candidate(self) -> None:
        candidates = _notifier()._candidates([_task(status="blocked", completed_at=None)])
        self.assertEqual(candidates[0]["kind"], "blocked")

    def test_hub_session_card_is_not_a_candidate(self) -> None:
        # Dashboard-originated work is visible on /tasks; only Slack-originated
        # cards route back to Slack.
        self.assertEqual(_notifier()._candidates([_task(session_id="hub_personal_abc_x")]), [])
        self.assertEqual(_notifier()._candidates([_task(session_id=None)]), [])

    def test_fresh_running_card_is_not_a_candidate(self) -> None:
        self.assertEqual(
            _notifier()._candidates([_task(status="running", completed_at=None)]), []
        )

    def test_long_running_card_becomes_a_stalled_candidate(self) -> None:
        started = WORKER.KanbanSync._epoch_to_iso(
            NOW - WORKER.KANBAN_NOTIFY_STALLED_AFTER_SECONDS - 60
        )
        candidates = _notifier()._candidates(
            [_task(status="running", completed_at=None, started_at=started)]
        )
        self.assertEqual(candidates[0]["kind"], "stalled")

    def test_ancient_done_card_is_never_replayed(self) -> None:
        # Guards against a reset claim table or restored volume spamming DMs.
        completed = WORKER.KanbanSync._epoch_to_iso(
            NOW - WORKER.KANBAN_NOTIFY_MAX_AGE_SECONDS - 60
        )
        self.assertEqual(_notifier()._candidates([_task(completed_at=completed)]), [])

    def test_other_statuses_are_ignored(self) -> None:
        for status in ("triage", "todo", "scheduled", "ready", "archived"):
            self.assertEqual(_notifier()._candidates([_task(status=status)]), [], status)


class ComposeTests(unittest.TestCase):
    def test_done_message_carries_the_result(self) -> None:
        text = _notifier()._compose("done", _task())
        self.assertIn("✅", text)
        self.assertIn("Summarize the blog link", text)
        self.assertIn("the blog argues X, Y, Z", text)

    def test_long_results_are_excerpted(self) -> None:
        text = _notifier()._compose("done", _task(result="y" * 5000))
        self.assertLess(len(text), 3200)
        self.assertIn("…", text)

    def test_blocked_message_asks_for_input(self) -> None:
        text = _notifier()._compose("blocked", _task(status="blocked"))
        self.assertIn("🛑", text)
        self.assertIn("Reply here", text)

    def test_stalled_message_names_the_hours(self) -> None:
        started = WORKER.KanbanSync._epoch_to_iso(NOW - 4 * 3600)
        text = _notifier()._compose("stalled", _task(status="running", started_at=started))
        self.assertIn("still running for 4h", text)

    def test_hub_link_is_appended_when_configured(self) -> None:
        with mock.patch.dict(WORKER.os.environ, {"HERMES_HUB_BASE_URL": "https://hub.example/"}):
            text = _notifier()._compose("done", _task())
        self.assertIn("<https://hub.example/tasks|", text)


class NotifyAllTests(unittest.TestCase):
    def _env(self):
        return mock.patch.dict(
            WORKER.os.environ,
            {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test", "MY_SAAD_SLACK_TEAM_ID": "T00000000"},
        )

    def test_claimed_card_is_posted_into_its_thread_and_finished(self) -> None:
        bridge = mock.Mock()
        bridge.claim_task_notifications.return_value = [_claimed_row()]
        with self._env(), mock.patch.object(WORKER, "post_slack_message", return_value=(True, None)) as post:
            delivered = _notifier().notify_all(bridge, [_target()], {RUNTIME_ID: [_task()]})
        self.assertEqual(delivered, 1)
        payload = post.call_args.args[1]
        self.assertEqual(payload["channel"], "D0900000000")
        self.assertEqual(payload["thread_ts"], "1754400000.000100")
        # Native identity keeps the AGENT badge; a username override would not.
        self.assertNotIn("username", payload)
        self.assertIn("✅", payload["text"])
        bridge.finish_task_notification.assert_called_once_with(
            "33333333-3333-4333-8333-333333333333"
        )

    def test_claim_payload_names_the_runtime_and_candidates(self) -> None:
        bridge = mock.Mock()
        bridge.claim_task_notifications.return_value = []
        with self._env():
            _notifier().notify_all(bridge, [_target()], {RUNTIME_ID: [_task()]})
        runtime_id, candidates, resets = bridge.claim_task_notifications.call_args.args
        self.assertEqual(runtime_id, RUNTIME_ID)
        self.assertEqual(candidates[0]["session_id"], SLACK_SESSION)
        self.assertEqual(resets, [])

    def test_unblocked_card_releases_its_blocked_slot(self) -> None:
        # blocked → unblocked (running) → blocked again must notify again: the
        # active card is reported as a reset so the definer deletes its
        # `blocked` row (20260807070000).
        bridge = mock.Mock()
        bridge.claim_task_notifications.return_value = []
        board = [
            _task(status="running", completed_at=None),
            _task(task_id="t_other", session_id="hub_personal_x_y", status="running", completed_at=None),
        ]
        with self._env():
            _notifier().notify_all(bridge, [_target()], {RUNTIME_ID: board})
        _, candidates, resets = bridge.claim_task_notifications.call_args.args
        self.assertEqual(candidates, [])
        self.assertEqual(resets, [{"task_id": "t_ab12cd"}])

    def test_company_runtimes_are_skipped(self) -> None:
        bridge = mock.Mock()
        with self._env():
            _notifier().notify_all(bridge, [_target(workspace_mode="company")], {RUNTIME_ID: [_task()]})
        bridge.claim_task_notifications.assert_not_called()

    def test_missing_token_is_a_noop(self) -> None:
        bridge = mock.Mock()
        with mock.patch.dict(WORKER.os.environ, {"MY_SAAD_SLACK_BOT_TOKEN": ""}):
            self.assertEqual(_notifier().notify_all(bridge, [_target()], {RUNTIME_ID: [_task()]}), 0)
        bridge.claim_task_notifications.assert_not_called()

    def test_team_mismatch_finishes_without_posting(self) -> None:
        bridge = mock.Mock()
        bridge.claim_task_notifications.return_value = [_claimed_row(slack_team_id="TOTHER")]
        with self._env(), mock.patch.object(WORKER, "post_slack_message") as post:
            _notifier().notify_all(bridge, [_target()], {RUNTIME_ID: [_task()]})
        post.assert_not_called()
        bridge.finish_task_notification.assert_called_once_with(
            "33333333-3333-4333-8333-333333333333", error_code="slack_not_configured"
        )

    def test_post_failure_is_recorded_not_raised(self) -> None:
        bridge = mock.Mock()
        bridge.claim_task_notifications.return_value = [_claimed_row()]
        with self._env(), \
                mock.patch.object(WORKER, "post_slack_message", return_value=(False, "channel_not_found")), \
                mock.patch.object(WORKER, "ops_notify") as ops:
            self.assertEqual(_notifier().notify_all(bridge, [_target()], {RUNTIME_ID: [_task()]}), 0)
        bridge.finish_task_notification.assert_called_once_with(
            "33333333-3333-4333-8333-333333333333", error_code="channel_not_found"
        )
        ops.assert_called_once()

    def test_claim_failure_does_not_take_down_the_pass(self) -> None:
        bridge = mock.Mock()
        bridge.claim_task_notifications.side_effect = WORKER.HttpFailure(503)
        with self._env():
            self.assertEqual(_notifier().notify_all(bridge, [_target()], {RUNTIME_ID: [_task()]}), 0)

    def test_a_board_with_no_candidates_never_calls_the_rpc(self) -> None:
        bridge = mock.Mock()
        with self._env():
            _notifier().notify_all(
                bridge, [_target()], {RUNTIME_ID: [_task(session_id="hub_personal_x_y")]}
            )
        bridge.claim_task_notifications.assert_not_called()


if __name__ == "__main__":
    unittest.main()
