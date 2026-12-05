"""The kanban guardian: board mirror + notification cadence that must survive
long agent turns in the single-threaded job loop.

2026-08-08 incident: a 30-minute chat turn froze the worker's whole loop, so
the Hub mirror stopped syncing and a blocked card never notified. The fix moves
the sync + both notification rails to a background thread; these cover the
one-pass body (the loop wrapper is a thin interval wrapper around it).
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_guardian_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"


def _target(workspace_mode: str = "personal"):
    return WORKER.RuntimeTarget(
        RUNTIME_ID,
        {
            "api_key": "test-key",
            "base_url": "http://127.0.0.1:9201",
            "container_ref": "hermes-test",
            "profile": "default",
            "workspace_mode": workspace_mode,
        },
    )


class GuardianOnceTests(unittest.TestCase):
    def _fakes(self):
        bridge = mock.Mock()
        runtime = mock.Mock()
        runtime.targets = {"a": _target(), "b": _target(workspace_mode="company")}
        sync = mock.Mock()
        sync.boards = {"board": [{"task_id":"task", "status":"done"}]}
        sync.extras = {}
        sync.latest_runs = {"latest": "runs"}
        notifier = mock.Mock()
        personal = mock.Mock()
        personal.due.return_value = True
        routines = mock.Mock()
        routines.names = {"names": "roster"}
        return bridge, runtime, sync, notifier, personal, routines

    def test_planning_root_does_not_notify_as_finished_deliverable(self):
        bridge,runtime,sync,notifier,personal,routines=self._fakes()
        sync.boards["board"].append({"task_id":"root","status":"done"})
        sync.extras={"board":{"root":{"swarm_planning":True}}}
        WORKER.kanban_guardian_once(bridge,runtime,sync,notifier,personal,routines)
        self.assertEqual([row["task_id"] for row in notifier.notify_all.call_args.args[2]["board"]],["task"])
        self.assertEqual([row["task_id"] for row in personal.run.call_args.args[2]["board"]],["task"])

    def test_sync_then_both_notification_rails_run(self) -> None:
        bridge, runtime, sync, notifier, personal, routines = self._fakes()
        WORKER.kanban_guardian_once(bridge, runtime, sync, notifier, personal, routines)
        expected_targets = list(runtime.targets.values())
        sync.sync_all.assert_called_once()
        self.assertEqual(list(sync.sync_all.call_args.args[1]), expected_targets)
        notifier.notify_all.assert_called_once()
        self.assertEqual(list(notifier.notify_all.call_args.args[1]), expected_targets)
        personal.run.assert_called_once()
        self.assertEqual(list(personal.run.call_args.args[1]), expected_targets)
        self.assertEqual(personal.run.call_args.args[2], sync.boards)
        self.assertEqual(personal.run.call_args.args[3], sync.latest_runs)
        self.assertEqual(personal.run.call_args.args[4], routines.names)

    def test_personal_rail_is_skipped_when_not_due(self) -> None:
        bridge, runtime, sync, notifier, personal, routines = self._fakes()
        personal.due.return_value = False
        WORKER.kanban_guardian_once(bridge, runtime, sync, notifier, personal, routines)
        personal.run.assert_not_called()

    def test_a_failing_sync_never_skips_the_notification_rails(self) -> None:
        bridge, runtime, sync, notifier, personal, routines = self._fakes()
        sync.sync_all.side_effect = RuntimeError("docker exec failed")
        WORKER.kanban_guardian_once(bridge, runtime, sync, notifier, personal, routines)
        notifier.notify_all.assert_called_once()
        personal.run.assert_called_once()

    def test_a_failing_notifier_never_escapes(self) -> None:
        bridge, runtime, sync, notifier, personal, routines = self._fakes()
        notifier.notify_all.side_effect = RuntimeError("slack down")
        # Must not raise: the cadence survives and the next pass retries.
        WORKER.kanban_guardian_once(bridge, runtime, sync, notifier, personal, routines)
        personal.run.assert_called_once()


class RuntimeRefTests(unittest.TestCase):
    def test_ref_follows_a_rebind(self) -> None:
        first = mock.Mock()
        ref = WORKER._RuntimeRef(first)
        self.assertIs(ref.runtime, first)
        second = mock.Mock()
        ref.runtime = second
        self.assertIs(ref.runtime, second)


class GuardianWaitTests(unittest.TestCase):
    """The guardian never spends more than half of wall time booting the CLI
    inside a runtime container: every read is a cold `hermes` process at 100%
    of a core, and back-to-back passes read as a pegged CPU to the doctor."""

    def test_idle_board_waits_the_full_interval(self) -> None:
        self.assertEqual(
            WORKER.guardian_next_wait(busy=False, pass_seconds=3.0, since_full=3.0),
            WORKER.KANBAN_SYNC_INTERVAL_SECONDS - 3.0,
        )

    def test_busy_board_uses_the_busy_cadence(self) -> None:
        self.assertEqual(
            WORKER.guardian_next_wait(busy=True, pass_seconds=3.0, since_full=3.0),
            WORKER.KANBAN_SYNC_BUSY_INTERVAL_SECONDS,
        )

    def test_a_slow_pass_is_followed_by_at_least_as_much_quiet(self) -> None:
        # 30s of CLI boots -> at least 30s of sleep, even on a busy board and
        # even when the next full pass is already due.
        self.assertEqual(WORKER.guardian_next_wait(busy=True, pass_seconds=30.0, since_full=30.0), 30.0)
        self.assertEqual(WORKER.guardian_next_wait(busy=True, pass_seconds=70.0, since_full=70.0), 70.0)

    def test_the_next_full_pass_is_never_pushed_out_by_a_fast_pass(self) -> None:
        # 55s since the last full pass on a busy board: wake for it in 5s, not 12.
        self.assertEqual(WORKER.guardian_next_wait(busy=True, pass_seconds=1.0, since_full=55.0), 5.0)


if __name__ == "__main__":
    unittest.main()
