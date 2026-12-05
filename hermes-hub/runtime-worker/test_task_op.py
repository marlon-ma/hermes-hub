"""The Kanban write path: a queued dashboard op becomes a `hermes kanban` call.

`enqueue_agent_task_op` (SQL) drops create/comment/unblock/archive rows into
`runtime_agent_task_ops`; the worker claims one, runs the matching CLI verb in
the container, and records the outcome — the new task id for a create, an error
for a failure. These cover the argv construction (the security-sensitive part:
user text must never be read as a flag) and the success/failure bookkeeping.
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_task_op_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"


def _target(container_ref: str | None = "hermes-marlon-personal"):
    return WORKER.RuntimeTarget(
        RUNTIME_ID,
        {
            "api_key": "test-key",
            "base_url": "http://127.0.0.1:9201",
            "container_ref": container_ref,
            "profile": "default",
        },
    )


def _op(**overrides):
    op = {
        "id": "op-abc",
        "runtime_id": RUNTIME_ID,
        "op": "create",
        "title": "Draft the weekly digest",
        "body": None,
        "assignee": "default",
        "priority": 0,
        "parent_task_id": None,
        "target_task_id": None,
        "note": None,
    }
    op.update(overrides)
    return op


class NativeReviewCommandTests(unittest.TestCase):
    def test_review_commands_use_current_native_verbs_without_forcing_claims(self):
        runner = WORKER.TaskOpRunner(board="research")
        args = runner.command(_op(op="request-review", target_task_id="same", assignee="researcher", note="Checked sources"))
        self.assertEqual(args, ["request-review", "--reviewer", "researcher", "--summary", "Checked sources", "--", "same"])
        self.assertNotIn("--force", args)
        self.assertEqual(runner.command(_op(op="request-changes", target_task_id="same", note="--help")), ["request-changes", "--", "same", "--help"])
        self.assertEqual(runner.command(_op(op="reopen-review", target_task_id="same", note="Retry")), ["reopen-review", "--reason", "Retry", "--", "same"])


class TaskOpCommandTests(unittest.TestCase):
    def test_create_ends_options_before_the_title(self) -> None:
        args = WORKER.TaskOpRunner().command(_op(title="--triage"))
        # The `--` sentinel means a hostile title can never be read as a flag.
        self.assertIn("--", args)
        self.assertEqual(args[-1], "--triage")
        self.assertLess(args.index("--"), args.index("--triage"))
        self.assertIn("--json", args)
        self.assertEqual(args[args.index("--idempotency-key") + 1], "op-abc")

    def test_create_includes_body_assignee_priority_parent(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(body="do the thing", assignee="fintech-pulse", priority=5, parent_task_id="t_parent")
        )
        self.assertEqual(args[args.index("--body") + 1], "do the thing")
        self.assertEqual(args[args.index("--assignee") + 1], "fintech-pulse")
        self.assertEqual(args[args.index("--priority") + 1], "5")
        self.assertEqual(args[args.index("--parent") + 1], "t_parent")

    def test_create_omits_zero_priority_and_empty_body(self) -> None:
        args = WORKER.TaskOpRunner().command(_op(priority=0, body=None))
        self.assertNotIn("--priority", args)
        self.assertNotIn("--body", args)

    def test_create_carries_workspace_skills_and_triage(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(
                workspace="worktree",
                skills="translation, github-code-review",
                target_status="triage",
            )
        )
        self.assertEqual(args[args.index("--workspace") + 1], "worktree")
        self.assertEqual(args.count("--skill"), 2)
        self.assertIn("translation", args)
        self.assertIn("github-code-review", args)
        self.assertIn("--triage", args)
        self.assertIn("--created-by", args)
        self.assertEqual(args[args.index("--created-by") + 1], "dashboard")

    def test_reassign_targets_the_task_after_the_sentinel(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="reassign", title=None, target_task_id="t_9", assignee="writer")
        )
        self.assertEqual(args, ["assign", "--", "t_9", "writer"])

    def test_complete_carries_an_optional_result(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="complete", title=None, target_task_id="t_9", note="did the thing")
        )
        self.assertEqual(args, ["complete", "--result", "did the thing", "--", "t_9"])
        bare = WORKER.TaskOpRunner().command(_op(op="complete", title=None, target_task_id="t_9"))
        self.assertEqual(bare, ["complete", "--", "t_9"])

    def test_block_defaults_to_needs_input_and_carries_a_reason(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="block", title=None, target_task_id="t_9", note="which vendor?")
        )
        self.assertEqual(args, ["block", "--kind", "needs_input", "--", "t_9", "which vendor?"])
        typed = WORKER.TaskOpRunner().command(
            _op(op="block", title=None, target_task_id="t_9", target_status="capability")
        )
        self.assertEqual(typed, ["block", "--kind", "capability", "--", "t_9", "Blocked from the Hub board."])

    def test_promote_and_schedule_target_the_task(self) -> None:
        args = WORKER.TaskOpRunner().command(_op(op="promote", title=None, target_task_id="t_9"))
        self.assertEqual(args, ["promote", "--", "t_9"])
        args = WORKER.TaskOpRunner().command(_op(op="schedule", title=None, target_task_id="t_9", note="after lunch"))
        self.assertEqual(args, ["schedule", "--", "t_9", "after lunch"])

    def test_reclaim_targets_the_task_after_the_sentinel(self) -> None:
        args = WORKER.TaskOpRunner().command(_op(op="reclaim", title=None, target_task_id="t_9"))
        self.assertEqual(args, ["reclaim", "--", "t_9"])

    def test_delete_purges_an_archived_card(self) -> None:
        args = WORKER.TaskOpRunner().command(_op(op="delete", title=None, target_task_id="t_9"))
        self.assertEqual(args, ["archive", "--rm", "t_9"])

    def test_comment_passes_id_and_text_after_the_sentinel(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="comment", title=None, target_task_id="t_9", note="looks wrong")
        )
        self.assertEqual(args[0], "comment")
        self.assertEqual(args[-2:], ["t_9", "looks wrong"])
        self.assertIn("--", args)

    def test_unblock_reason_precedes_the_sentinel(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="unblock", title=None, target_task_id="t_9", note="approved")
        )
        self.assertEqual(args[0], "unblock")
        self.assertEqual(args[args.index("--reason") + 1], "approved")
        self.assertEqual(args[-1], "t_9")
        self.assertLess(args.index("--reason"), args.index("--"))

    def test_unblock_without_a_reason_still_targets_the_task(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="unblock", title=None, target_task_id="t_9", note=None)
        )
        self.assertNotIn("--reason", args)
        self.assertEqual(args[-1], "t_9")

    def test_archive_targets_the_task_after_the_sentinel(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="archive", title=None, target_task_id="t_9")
        )
        self.assertEqual(args, ["archive", "--", "t_9"])

    def test_specify_runs_the_auxiliary_rewrite_as_dashboard(self) -> None:
        args = WORKER.TaskOpRunner().command(
            _op(op="specify", title=None, target_task_id="t_9")
        )
        self.assertEqual(args, ["specify", "--author", "dashboard", "--json", "--", "t_9"])

    def test_unknown_op_is_rejected(self) -> None:
        with self.assertRaises(RuntimeError):
            WORKER.TaskOpRunner().command(_op(op="explode", title=None, target_task_id="t_9"))


class TaskOpRunTests(unittest.TestCase):
    def setUp(self) -> None:
        # Most cases test a settled task. Live-process tests override this.
        patcher = mock.patch.object(WORKER.TaskOpRunner, "_worker_pid", return_value=None)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_create_returns_the_id_from_json_output(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout=json.dumps({"id": "t_new01"}), stderr="")
            created, result = runner.run(_target(), _op())
        command = run.call_args.args[0]
        self.assertEqual(command[:2], [runner.docker_bin, "exec"])
        self.assertIn("10000:10000", command)
        self.assertEqual(created, "t_new01")
        self.assertIn("t_new01", result)

    def test_create_survives_unparseable_output(self) -> None:
        # A future CLI that stops printing JSON must not fail a real creation.
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout="Created t_x", stderr="")
            created, _ = runner.run(_target(), _op())
        self.assertIsNone(created)

    def test_non_zero_exit_raises_with_the_stderr_tail(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=1, stdout="", stderr="boom\nno such task")
            with self.assertRaises(RuntimeError) as caught:
                runner.run(_target(), _op(op="comment", title=None, target_task_id="t_9", note="x"))
        self.assertIn("no such task", str(caught.exception))

    def test_unblock_of_an_already_unblocked_card_is_a_success(self) -> None:
        """The mirror can lag the real board; a stale Unblock must not fail."""
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(
                returncode=1, stdout="", stderr="cannot unblock t_9 (not blocked/scheduled?)"
            )
            created, result = runner.run(
                _target(), _op(op="unblock", title=None, target_task_id="t_9")
            )
        self.assertIsNone(created)
        self.assertIn("already unblocked", result)

    def test_archive_of_an_already_archived_card_is_a_success(self) -> None:
        """A direct container archive can beat the queued op; don't fail it."""
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(
                returncode=1, stdout="", stderr="cannot archive t_9 (unknown id or terminal state)"
            )
            created, result = runner.run(
                _target(), _op(op="archive", title=None, target_task_id="t_9")
            )
        self.assertIn("already archived", result)

    def test_reclaim_run_reports_stopped(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout="", stderr="")
            _, result = runner.run(_target(), _op(op="reclaim", title=None, target_task_id="t_9"))
        self.assertEqual(result, "Stopped.")

    def test_delete_run_reports_permanent_removal(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout="Deleted t_9", stderr="")
            _, result = runner.run(_target(), _op(op="delete", title=None, target_task_id="t_9"))
        self.assertEqual(result, "Deleted permanently.")

    def test_delete_archives_before_permanent_removal(self) -> None:
        runner = WORKER.TaskOpRunner()
        calls = []
        def execute(target, args, **kwargs):
            calls.append(args)
            return mock.Mock(returncode=0, stdout="", stderr="")
        with mock.patch.object(runner, "_stop_worker") as stop:
            with mock.patch.object(runner, "_exec", side_effect=execute):
                runner.run(_target(), _op(op="delete", title=None, target_task_id="t_9"))
        stop.assert_called_once()
        self.assertEqual(calls, [["archive", "--", "t_9"], ["archive", "--rm", "t_9"]])

    def test_delete_does_not_purge_after_an_archive_failure(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(runner, "_stop_worker"):
            with mock.patch.object(runner, "_exec", return_value=mock.Mock(returncode=1, stdout="", stderr="permission denied")) as execute:
                with self.assertRaisesRegex(RuntimeError, "permission denied"):
                    runner.run(_target(), _op(op="delete", title=None, target_task_id="t_9"))
        self.assertEqual(execute.call_count, 1)

    def test_archive_parks_and_terms_a_running_worker_first(self) -> None:
        """Never leave a full-permission orphan behind its card (2026-08-08)."""
        runner = WORKER.TaskOpRunner()
        calls: list[list[str]] = []
        with mock.patch.object(WORKER.TaskOpRunner, "_worker_pid", return_value=4242) as pid, mock.patch.object(runner, "_wait_worker_exit", return_value=True):
            with mock.patch.object(WORKER.TaskOpRunner, "_exec_raw", side_effect=lambda *a, **k: (
                calls.append(a[1]), mock.Mock(returncode=0)
            )[1]):
                with mock.patch.object(WORKER.subprocess, "run") as run:
                    run.return_value = mock.Mock(returncode=0, stdout="", stderr="")
                    runner.run(_target(), _op(op="archive", title=None, target_task_id="t_9"))
        pid.assert_called_once()
        self.assertTrue(any(cmd and cmd[0] == "hermes" and cmd[1] == "kanban" and cmd[2] == "block" for cmd in calls))
        self.assertTrue(any(cmd and cmd[0] == "kill" and cmd[1] == "-TERM" and cmd[2] == "4242" for cmd in calls))

    def test_archive_kills_hard_when_term_fails(self) -> None:
        runner = WORKER.TaskOpRunner()
        calls: list[list[str]] = []
        with mock.patch.object(WORKER.TaskOpRunner, "_worker_pid", return_value=7), mock.patch.object(runner, "_wait_worker_exit", side_effect=[False, True]):
            with mock.patch.object(WORKER.TaskOpRunner, "_exec_raw", side_effect=lambda *a, **k: (
                calls.append(a[1]),
                mock.Mock(returncode=1 if a[1] == ["kill", "-TERM", "7"] else 0),
            )[1]):
                with mock.patch.object(WORKER.subprocess, "run") as run:
                    run.return_value = mock.Mock(returncode=0, stdout="", stderr="")
                    runner.run(_target(), _op(op="archive", title=None, target_task_id="t_9"))
        self.assertTrue(any(cmd == ["kill", "-KILL", "7"] for cmd in calls))

    def test_archive_verifies_exit_and_escalates_when_term_is_ignored(self) -> None:
        runner = WORKER.TaskOpRunner()
        calls = []
        killed = False
        def execute(target, args, **kwargs):
            nonlocal killed
            calls.append(args)
            if args[:2] == ["kill", "-KILL"]:
                killed = True
            if args[:2] == ["kill", "-0"] and killed:
                return mock.Mock(returncode=1, stderr="No such process")
            return mock.Mock(returncode=0, stderr="")
        with mock.patch.object(runner, "_worker_pid", return_value=4242):
            with mock.patch.object(runner, "_exec_raw", side_effect=execute):
                with mock.patch.object(WORKER.time, "sleep"):
                    runner._stop_worker(_target(), "t_9")
        self.assertIn(["kill", "-KILL", "4242"], calls)
        parked = next(index for index, args in enumerate(calls) if args[:3] == ["hermes", "kanban", "block"])
        self.assertGreater(parked, calls.index(["kill", "-KILL", "4242"]))
        self.assertFalse(any("reclaim" in args for args in calls))

    def test_archive_can_continue_when_worker_finishes_during_stop(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(runner, "_worker_pid", side_effect=[4242, None]) as read:
            with mock.patch.object(runner, "_wait_worker_exit", return_value=True):
                with mock.patch.object(runner, "_exec_raw", return_value=mock.Mock(returncode=1, stderr="already completed")):
                    runner._stop_worker(_target(), "t_9")
        self.assertEqual(read.call_count, 2)

    def test_parking_does_not_generate_a_request_for_user_input(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(runner, "_worker_pid", return_value=4242):
            with mock.patch.object(runner, "_wait_worker_exit", return_value=True):
                with mock.patch.object(runner, "_exec_raw", return_value=mock.Mock(returncode=0)) as execute:
                    runner._stop_worker(_target(), "t_9")
        parked = execute.call_args.args[1]
        self.assertEqual(parked[4], "capability")
        self.assertIn("your request", parked[-1])

    def test_delete_does_not_continue_when_a_worker_cannot_be_stopped(self) -> None:
        runner = WORKER.TaskOpRunner()
        with mock.patch.object(runner, "_worker_pid", return_value=4242):
            with mock.patch.object(runner, "_exec_raw", return_value=mock.Mock(returncode=1, stderr="Operation not permitted")):
                with mock.patch.object(runner, "_exec") as execute:
                    with self.assertRaisesRegex(RuntimeError, "Could not verify|could not be stopped"):
                        runner.run(_target(), _op(op="delete", title=None, target_task_id="t_9"))
        execute.assert_not_called()

    def test_a_runtime_without_a_container_raises(self) -> None:
        with self.assertRaises(RuntimeError):
            WORKER.TaskOpRunner().run(_target(container_ref=None), _op())


class TaskWorkerPidTests(unittest.TestCase):
    def test_only_running_tasks_use_their_current_worker_pid(self) -> None:
        for status, pid, expected in [("running", 4242, 4242), ("done", 4242, None), ("archived", 4242, None), ("ready", None, None)]:
            runner = WORKER.TaskOpRunner()
            with mock.patch.object(runner, "_exec_raw", return_value=mock.Mock(returncode=0, stdout=json.dumps({"status": status, "pid": pid}))) as read:
                self.assertEqual(runner._worker_pid(_target(), "t_9"), expected)
            self.assertEqual(read.call_args.args[1][-1], "t_9")
            self.assertIn("where id = ?", read.call_args.args[1][2])

    def test_unknown_live_worker_prevents_unsafe_removal(self) -> None:
        for pid in [None, 0, 1, True, "4242"]:
            runner = WORKER.TaskOpRunner()
            with mock.patch.object(runner, "_exec_raw", return_value=mock.Mock(returncode=0, stdout=json.dumps({"status": "running", "pid": pid}))):
                with self.assertRaisesRegex(RuntimeError, "no valid worker id"):
                    runner._worker_pid(_target(), "t_9")

    def test_unreadable_state_is_not_treated_as_no_worker(self) -> None:
        runner = WORKER.TaskOpRunner()
        for response in [mock.Mock(returncode=1, stdout=""), mock.Mock(returncode=0, stdout="invalid")]:
            with mock.patch.object(runner, "_exec_raw", return_value=response):
                with self.assertRaisesRegex(RuntimeError, "Could not check"):
                    runner._worker_pid(_target(), "t_9")


class ClaimTaskOpTests(unittest.TestCase):
    """Claiming must be crash-safe: a permission or transient error on this path
    returns None, never propagates. A raise here would take down the whole worker
    loop — chat, Slack, provisioning — which is exactly what a missing SELECT
    grant did on the pilot before this was hardened."""

    def _bridge(self):
        bridge = WORKER.SupabaseBridge.__new__(WORKER.SupabaseBridge)
        bridge.runtime_ids = (RUNTIME_ID,)
        bridge.user_id = "worker-user"
        return bridge

    def test_http_failure_returns_none_instead_of_raising(self) -> None:
        bridge = self._bridge()
        with mock.patch.object(bridge, "rest", side_effect=WORKER.HttpFailure(403)):
            self.assertIsNone(bridge.claim_task_op())

    def test_no_queued_ops_returns_none(self) -> None:
        bridge = self._bridge()
        with mock.patch.object(bridge, "rest", return_value=[]):
            self.assertIsNone(bridge.claim_task_op())

    def test_a_claimed_op_is_returned(self) -> None:
        bridge = self._bridge()
        op = {"id": "op-1", "op": "create", "title": "x", "runtime_id": RUNTIME_ID}
        # GET returns the queued op; the PATCH claim returns the representation.
        with mock.patch.object(bridge, "rest", return_value=[op]):
            self.assertEqual(bridge.claim_task_op(), op)

    def test_lost_claim_race_returns_none(self) -> None:
        bridge = self._bridge()
        op = {"id": "op-1", "op": "create", "title": "x"}
        outcomes = [[op], []]  # GET finds it; PATCH claims nothing (another worker won)
        with mock.patch.object(bridge, "rest", side_effect=lambda *a, **k: outcomes.pop(0)):
            self.assertIsNone(bridge.claim_task_op())


class ProcessTaskOpTests(unittest.TestCase):
    def _runtime(self, target):
        runtime = mock.Mock()
        runtime.targets = {RUNTIME_ID: target} if target else {}
        return runtime

    def test_success_records_the_created_task_id(self) -> None:
        bridge = mock.Mock()
        bridge.rest.return_value = True
        runner = mock.Mock()
        runner.run.return_value = ("t_new01", "Created task t_new01.")
        WORKER.process_task_op(bridge, self._runtime(_target()), runner, _op())
        bridge.finish_task_op.assert_called_once()
        self.assertEqual(bridge.finish_task_op.call_args.kwargs["created_task_id"], "t_new01")
        self.assertIsNone(bridge.finish_task_op.call_args.kwargs.get("error"))

    def test_failure_records_the_error_and_does_not_raise(self) -> None:
        bridge = mock.Mock()
        bridge.rest.return_value = True
        runner = mock.Mock()
        runner.run.side_effect = RuntimeError("kanban blew up")
        WORKER.process_task_op(bridge, self._runtime(_target()), runner, _op())
        self.assertEqual(bridge.finish_task_op.call_args.kwargs["error"], "kanban blew up")

    def test_missing_target_is_a_recorded_failure_not_a_crash(self) -> None:
        bridge = mock.Mock()
        bridge.rest.return_value = True
        runner = mock.Mock()
        WORKER.process_task_op(bridge, self._runtime(None), runner, _op())
        runner.run.assert_not_called()
        self.assertIn("error", bridge.finish_task_op.call_args.kwargs)


class ExecutionAuthorizationTests(unittest.TestCase):
    def test_native_assignee_and_reviewer_are_both_authorized(self):
        runner = WORKER.TaskOpRunner(board="research")
        with mock.patch.object(runner,"_exec",return_value=mock.Mock(returncode=0,stdout=json.dumps({"task":{"id":"same","assignee":"implementer"},"events":[]}))):
            self.assertEqual(runner.execution_profiles(_target(),_op(op="promote",target_task_id="same",assignee=None)),["implementer"])
            self.assertEqual(runner.execution_profiles(_target(),_op(op="request-review",target_task_id="same",assignee="reviewer")),["implementer","reviewer"])

    def test_review_return_requires_latest_implementer(self):
        runner=WORKER.TaskOpRunner()
        payload={"task":{"id":"same","assignee":"reviewer"},"events":[{"kind":"review_requested","payload":{"implementer":"old"}},{"kind":"review_requested","payload":{"implementer":"restricted"}}]}
        with mock.patch.object(runner,"_exec",return_value=mock.Mock(returncode=0,stdout=json.dumps(payload))), mock.patch.object(runner,"_exec_raw",return_value=mock.Mock(returncode=0,stdout=json.dumps("restricted"))) as raw:
            self.assertEqual(runner.execution_profiles(_target(),_op(op="reopen-review",target_task_id="same",assignee=None)),["restricted","reviewer"])
            self.assertIn("ORDER BY id DESC LIMIT 1", raw.call_args.args[1][4])
            self.assertEqual(raw.call_args.args[1][-2:], ["/opt/data/kanban.db","same"])

    def test_revoked_queued_operation_never_mutates(self):
        runner=mock.Mock();runner.execution_profiles.return_value=["restricted"]
        bridge=mock.Mock();bridge.rest.return_value=False
        runtime=mock.Mock();runtime.targets={RUNTIME_ID:_target()}
        WORKER.process_task_op(bridge,runtime,runner,_op(op="unblock",target_task_id="same",assignee=None))
        runner.run.assert_not_called()
        self.assertIn("authorized",bridge.finish_task_op.call_args.kwargs["error"])

    def test_missing_native_task_fails_closed(self):
        runner=WORKER.TaskOpRunner()
        with mock.patch.object(runner,"_exec",return_value=mock.Mock(returncode=0,stdout="{}")):
            with self.assertRaises(RuntimeError):runner.execution_profiles(_target(),_op(op="unblock",target_task_id="same"))


class SwarmTaskOpTests(unittest.TestCase):
    def test_swarm_command_uses_native_roles_and_queue_idempotency(self):
        spec={"title":"Research goal","workers":[{"profile":"researcher","title":"Read sources"}],"verifier":"reviewer","synthesizer":"writer","idempotency_key":"caller-key"}
        op=_op(op="swarm",swarm_spec=spec)
        runner=WORKER.TaskOpRunner(board="research")
        self.assertEqual(runner.execution_profiles(_target(),op),["researcher","reviewer","writer"])
        argv=runner.command(op)
        self.assertEqual(argv[:3],["swarm","--worker","researcher:Read sources"])
        self.assertEqual(argv[argv.index("--idempotency-key")+1],"op-abc")
        result={"root_id":"root","worker_ids":["worker"],"verifier_id":"verify","synthesizer_id":"synth"}
        with mock.patch.object(runner,"_prepare_swarm_attempt",return_value=None), mock.patch.object(runner,"_exec",return_value=mock.Mock(returncode=0,stdout=json.dumps(result))):
            root,topology=runner.run(_target(),op)
        self.assertEqual(root,"root");self.assertEqual(json.loads(topology),result)


class SwarmRetrySafetyTests(unittest.TestCase):
    topology = {"root_id": "root", "worker_ids": ["worker"], "verifier_id": "verify", "synthesizer_id": "synth"}

    def attempt(self, path, operation="op-abc"):
        return subprocess.run([sys.executable, "-c", WORKER.TaskOpRunner._swarm_attempt_script(), str(path), operation], capture_output=True, text=True)

    def database(self, directory):
        path = pathlib.Path(directory).resolve() / "kanban.db"
        db = sqlite3.connect(path)
        db.executescript("CREATE TABLE tasks(id TEXT,status TEXT,idempotency_key TEXT); CREATE TABLE task_comments(id INTEGER PRIMARY KEY,task_id TEXT,body TEXT);")
        return path, db

    def test_archived_root_returns_original_topology_without_dispatch(self):
        with tempfile.TemporaryDirectory() as temporary:
            path, db = self.database(temporary)
            db.execute("INSERT INTO tasks VALUES('root','archived','op-abc')")
            db.execute("INSERT INTO task_comments VALUES(1,'root',?)", ('[swarm:blackboard] ' + json.dumps({"key": "topology", "value": self.topology}),))
            db.commit(); db.close()
            prepared = self.attempt(path)
            self.assertEqual(prepared.returncode, 0, prepared.stderr)
            self.assertEqual(json.loads(prepared.stdout)["existing"], self.topology)
            runner = WORKER.TaskOpRunner()
            spec = {"title": "Goal", "workers": [{"profile": "worker", "title": "Work"}], "verifier": "verify", "synthesizer": "synth"}
            with mock.patch.object(runner, "_exec_raw", return_value=prepared), mock.patch.object(runner, "_exec") as execute:
                root, topology = runner.run(_target(), _op(op="swarm", swarm_spec=spec))
            self.assertEqual(root, "root"); self.assertEqual(json.loads(topology), self.topology)
            execute.assert_not_called()
            db = sqlite3.connect(path)
            db.execute("DELETE FROM tasks"); db.execute("DELETE FROM task_comments")
            db.commit(); db.close()
            self.assertNotEqual(self.attempt(path).returncode, 0, "Purged recovered root must not redispatch")

    def test_unconfirmed_or_purged_attempt_never_dispatches_again(self):
        with tempfile.TemporaryDirectory() as temporary:
            path, db = self.database(temporary); db.close()
            first = self.attempt(path)
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertIsNone(json.loads(first.stdout)["existing"])
            second = self.attempt(path)
            self.assertNotEqual(second.returncode, 0)
            self.assertIn("automatic retry refused", second.stderr)
            other = self.attempt(path, "another-op")
            self.assertEqual(other.returncode, 0, other.stderr)

    def test_ambiguous_or_malformed_native_root_fails_closed(self):
        for ambiguous in (False, True):
            with self.subTest(ambiguous=ambiguous), tempfile.TemporaryDirectory() as temporary:
                path, db = self.database(temporary)
                db.execute("INSERT INTO tasks VALUES('root','archived','op-abc')")
                if ambiguous: db.execute("INSERT INTO tasks VALUES('other','done','op-abc')")
                db.commit(); db.close()
                result = self.attempt(path)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((path.parent / '.hub-swarm-attempts').exists())

    def test_retry_lookup_never_follows_database_symlink(self):
        with tempfile.TemporaryDirectory() as temporary:
            path, db = self.database(temporary); db.close()
            link = path.parent / 'alias.db'; link.symlink_to(path)
            self.assertNotEqual(self.attempt(link).returncode, 0)


if __name__ == "__main__":
    unittest.main()

class ExecutionPreflightTests(unittest.TestCase):
    def test_missing_capabilities_stop_dispatch_before_mutation(self):
        runner=WORKER.TaskOpRunner()
        self.assertTrue(hasattr(runner,'preflight_profiles'),'Missing dispatch readiness gate')
        with mock.patch.object(WORKER.subprocess,'run',return_value=mock.Mock(returncode=3,stdout=json.dumps({'ready':False,'profile':'operations','missing_toolsets':['cronjob'],'missing_tools':['cronjob']}))):
            with self.assertRaisesRegex(RuntimeError,'cronjob'):
                runner.preflight_profiles(_target(),_op(assignee='operations'),['operations'])

    def test_non_execution_actions_do_not_require_execution_tools(self):
        runner=WORKER.TaskOpRunner()
        self.assertTrue(hasattr(runner,'preflight_profiles'),'Missing dispatch readiness gate')
        with mock.patch.object(WORKER.subprocess,'run') as execute:
            runner.preflight_profiles(_target(),_op(op='archive'),['operations'])
            execute.assert_not_called()

    def test_reassign_can_escape_an_incapable_current_agent(self):
        runner=WORKER.TaskOpRunner()
        with mock.patch.object(WORKER.subprocess,'run',return_value=mock.Mock(returncode=0,stdout=json.dumps({'ready':True,'profile':'researcher'}))) as execute:
            runner.preflight_profiles(_target(),_op(op='reassign',assignee='researcher'),['operations','researcher'])
        self.assertEqual(execute.call_count,1)
        self.assertIn('HERMES_HOME=/opt/data/profiles/researcher',execute.call_args.args[0])
        self.assertIn('--verify-tools', execute.call_args.kwargs['input'])
        self.assertNotIn('/opt/data/.hub/ensure-agent-reach.py', execute.call_args.args[0])
