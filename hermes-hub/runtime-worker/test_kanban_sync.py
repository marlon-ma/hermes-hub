from __future__ import annotations

import importlib.util
import json
import pathlib
import threading
import time
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_kanban_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"


def _target(
    container_ref: str | None = "hermes-marlon-personal",
    workspace_mode: str = "personal",
):
    return WORKER.RuntimeTarget(
        RUNTIME_ID,
        {
            "api_key": "test-key",
            "base_url": "http://127.0.0.1:9201",
            "container_ref": container_ref,
            "profile": "default",
            "workspace_mode": workspace_mode,
        },
    )


def _cli_task(**overrides):
    """Shaped like hermes_cli/kanban.py::_task_to_dict — epoch ints, no failure fields."""
    task = {
        "assignee": "fintech-pulse",
        "body": "…",
        "completed_at": None,
        "created_at": 1_754_400_000,
        "id": "t_ab12cd",
        "priority": 3,
        "result": None,
        "started_at": 1_754_400_060,
        "status": "running",
        "title": "Daily fintech digest",
    }
    task.update(overrides)
    return task


class BoardScopeTests(unittest.TestCase):
    def test_cli_and_sqlite_read_the_same_explicit_board(self):
        sync = WORKER.KanbanSync(board="research")
        calls = []
        def run(command, **kwargs):
            calls.append(command)
            return mock.Mock(returncode=0, stdout="[]", stderr="")
        with mock.patch.object(WORKER.subprocess, "run", side_effect=run):
            sync.read_board(_target())
            sync.read_links(_target())
        self.assertIn("HERMES_KANBAN_BOARD=research", calls[0])
        self.assertIn("/opt/data/kanban/boards/research/kanban.db", calls[1][-1])
        self.assertNotIn("file:/opt/data/kanban.db", calls[1][-1])


class KanbanNormalizeTests(unittest.TestCase):
    def test_epoch_integers_become_iso(self) -> None:
        # The RPC casts these with ::timestamptz; a raw epoch int fails the cast.
        row = WORKER.KanbanSync._normalize(_cli_task())
        self.assertEqual(row["task_created_at"], "2025-08-05T13:20:00Z")
        self.assertEqual(row["started_at"], "2025-08-05T13:21:00Z")
        self.assertIsNone(row["completed_at"])

    def test_cli_id_maps_to_task_id(self) -> None:
        row = WORKER.KanbanSync._normalize(_cli_task())
        self.assertEqual(row["task_id"], "t_ab12cd")
        self.assertEqual(row["assignee"], "fintech-pulse")
        self.assertEqual(row["priority"], 3)

    def test_unknown_status_is_preserved(self) -> None:
        row = WORKER.KanbanSync._normalize(_cli_task(status="future_native_state"))
        self.assertEqual(row["status"], "unknown")
        self.assertEqual(row["native_status"], "future_native_state")

    def test_review_status_is_accepted(self) -> None:
        row = WORKER.KanbanSync._normalize(_cli_task(status="review"))
        self.assertEqual(row["status"], "review")

    def test_scheduled_status_is_accepted(self) -> None:
        # Reported by `hermes kanban stats` on the live runtime, absent from docs.
        row = WORKER.KanbanSync._normalize(_cli_task(status="scheduled"))
        self.assertEqual(row["status"], "scheduled")

    def test_rows_without_an_id_or_title_are_dropped(self) -> None:
        self.assertIsNone(WORKER.KanbanSync._normalize(_cli_task(id="")))
        self.assertIsNone(WORKER.KanbanSync._normalize(_cli_task(title="   ")))

    def test_blank_assignee_becomes_null(self) -> None:
        self.assertIsNone(WORKER.KanbanSync._normalize(_cli_task(assignee=""))["assignee"])

    def test_zero_and_boolean_epochs_are_not_timestamps(self) -> None:
        self.assertIsNone(WORKER.KanbanSync._normalize(_cli_task(started_at=0))["started_at"])
        self.assertIsNone(WORKER.KanbanSync._normalize(_cli_task(started_at=True))["started_at"])

    def test_long_text_is_truncated_to_the_column_limits(self) -> None:
        row = WORKER.KanbanSync._normalize(_cli_task(title="x" * 900, result="y" * 9000))
        self.assertEqual(len(row["title"]), 500)
        self.assertEqual(len(row["result"]), 8000)


class KanbanReadBoardTests(unittest.TestCase):
    def test_command_matches_the_verified_invocation(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout=json.dumps([_cli_task()]))
            tasks = sync.read_board(_target())
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ["docker", "exec"])
        self.assertIn("--user", command)
        self.assertIn("10000:10000", command)
        self.assertIn("HERMES_HOME=/opt/data", command)
        # Archived cards must stay in the mirror or the RPC deletes them; the
        # sort keeps the newest work inside the board cap.
        self.assertEqual(
            command[-9:],
            ["hermes", "kanban", "--board", "default", "list", "--json", "--archived", "--sort", "created-desc"],
        )
        self.assertEqual(len(tasks), 1)

    def test_runtime_without_a_container_is_skipped(self) -> None:
        self.assertIsNone(WORKER.KanbanSync().read_board(_target(container_ref=None)))

    def test_non_zero_exit_yields_no_sync_rather_than_an_empty_board(self) -> None:
        # Returning [] here would delete every mirrored row for the runtime.
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=1, stdout="")
            self.assertIsNone(sync.read_board(_target()))

    def test_unparseable_output_yields_no_sync(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout="not json")
            self.assertIsNone(sync.read_board(_target()))

    def test_empty_board_is_a_real_empty_sync(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout="[]")
            self.assertEqual(sync.read_board(_target()), [])


class KanbanSyncAllTests(unittest.TestCase):
    def test_board_change_is_published_before_reading_run_history(self):
        sync = WORKER.KanbanSync()
        task = WORKER.KanbanSync._normalize(_cli_task())
        observed = []
        with mock.patch.object(sync, "read_board", return_value=[task]), \
             mock.patch.object(sync, "read_links", return_value=[]), \
             mock.patch.object(sync, "read_task_extras", return_value={}), \
             mock.patch.object(sync, "_sync_runs", side_effect=lambda *a: observed.append(sync.versions.get(RUNTIME_ID, 0))):
            sync.sync_all(mock.Mock(), [_target()])
        self.assertEqual(observed, [1], "Slow history reads must not hold back the live event")

    def test_run_history_poll_does_not_boot_cli_once_per_task(self):
        sync = WORKER.KanbanSync()
        tasks = [WORKER.KanbanSync._normalize(_cli_task(id=f"t_{i}")) for i in range(12)]
        with mock.patch.object(sync, "read_task_detail", return_value={"runs": []}) as detail, \
             mock.patch.object(WORKER.subprocess, "run", return_value=mock.Mock(returncode=0, stdout="{}")):
            sync._sync_runs(mock.Mock(), _target(), tasks)
        self.assertEqual(detail.call_count, 0)

    def setUp(self) -> None:
        # sync_all now probes kanban write health before reading the board;
        # keep the docker probe out of these board-focused tests.
        self.probe = mock.patch.object(WORKER.KanbanSync, "_probe_write", return_value=True)
        self.probe.start()
        self.addCleanup(self.probe.stop)
        self.list_attachments = mock.patch.object(
            WORKER.KanbanSync, "_list_attachments", return_value=[]
        )
        self.list_attachments.start()
        self.addCleanup(self.list_attachments.stop)
        self.list_attachments_bulk = mock.patch.object(
            WORKER.KanbanSync, "_list_attachments_bulk", return_value={}
        )
        self.list_attachments_bulk.start()
        self.addCleanup(self.list_attachments_bulk.stop)

    def test_one_bad_runtime_does_not_stop_the_others(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        good = _target()
        bad = _target(container_ref="broken-container")

        def read(target):
            if target.container_ref == "broken-container":
                raise RuntimeError("docker exec failed")
            return []

        with mock.patch.object(WORKER.KanbanSync, "read_board", side_effect=read):
            self.assertEqual(sync.sync_all(bridge, [bad, good]), 1)
        self.assertIn(good.runtime_id, sync.boards)
        # No task content reaches Supabase anymore (2026-08-08 decision).
        self.assertFalse(any(
            call.args[0] == "rpc/sync_runtime_agent_tasks" for call in bridge.rest.call_args_list
        ))

    def test_sync_keeps_the_board_in_memory_without_mirroring(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        task = WORKER.KanbanSync._normalize(_cli_task())
        with mock.patch.object(WORKER.KanbanSync, "read_board", return_value=[task]):
            self.assertEqual(sync.sync_all(bridge, [_target()]), 1)
        self.assertEqual(sync.boards[RUNTIME_ID][0]["task_id"], "t_ab12cd")
        self.assertFalse(any(
            "sync_runtime_agent_task" in call.args[0] for call in bridge.rest.call_args_list
        ))

    def test_personal_sync_keeps_the_result_in_memory_only(self) -> None:
        # 2026-08-08 decision: content lives in the container and is served
        # live by the bridge; nothing task-shaped mirrors to Supabase.
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        task = WORKER.KanbanSync._normalize(
            _cli_task(result="bounded outcome the owner reads on /tasks")
        )
        with mock.patch.object(WORKER.KanbanSync, "read_board", return_value=[task]):
            self.assertEqual(sync.sync_all(bridge, [_target()]), 1)
        self.assertEqual(sync.boards[RUNTIME_ID][0]["result"], "bounded outcome the owner reads on /tasks")
        self.assertFalse(any(
            "sync_runtime_agent_task" in call.args[0] for call in bridge.rest.call_args_list
        ))


class KanbanSyncBackoffTests(unittest.TestCase):
    """A stale target must not fail — and log — every single poll forever."""

    def setUp(self) -> None:
        self.probe = mock.patch.object(WORKER.KanbanSync, "_probe_write", return_value=True)
        self.probe.start()
        self.addCleanup(self.probe.stop)
        self.list_attachments = mock.patch.object(
            WORKER.KanbanSync, "_list_attachments", return_value=[]
        )
        self.list_attachments.start()
        self.addCleanup(self.list_attachments.stop)
        self.list_attachments_bulk = mock.patch.object(
            WORKER.KanbanSync, "_list_attachments_bulk", return_value={}
        )
        self.list_attachments_bulk.start()
        self.addCleanup(self.list_attachments_bulk.stop)

    def _sync(self, clock_value):
        return WORKER.KanbanSync(clock=lambda: clock_value[0])

    def test_a_stale_target_is_demoted_after_the_failure_limit(self) -> None:
        clock = [0.0]
        sync = WORKER.KanbanSync(clock=lambda: clock[0])
        bridge = mock.Mock()

        def read(_target):
            raise WORKER.HttpFailure(403)

        with mock.patch.object(WORKER.KanbanSync, "read_board", side_effect=read):
            # Run the poll FAILURE_LIMIT times: each fails, the last crosses the
            # threshold and suspends the runtime.
            for _ in range(WORKER.KanbanSync.FAILURE_LIMIT):
                clock[0] += 60.0
                sync.sync_all(bridge, [_target()])
            self.assertIn(RUNTIME_ID, sync._retry_after)

            # While suspended, read_board is not even called — the poll skips it.
            with mock.patch.object(WORKER.KanbanSync, "read_board") as read_board:
                clock[0] += 60.0  # a minute later, still inside the backoff window
                sync.sync_all(bridge, [_target()])
                read_board.assert_not_called()

    def test_recovery_clears_the_backoff(self) -> None:
        clock = [0.0]
        sync = WORKER.KanbanSync(clock=lambda: clock[0])
        bridge = mock.Mock()
        state = {"fail": True}

        def read(_target):
            if state["fail"]:
                raise WORKER.HttpFailure(403)
            return []

        with mock.patch.object(WORKER.KanbanSync, "read_board", side_effect=read):
            for _ in range(WORKER.KanbanSync.FAILURE_LIMIT):
                clock[0] += 60.0
                sync.sync_all(bridge, [_target()])
            self.assertIn(RUNTIME_ID, sync._retry_after)
            # Past the backoff window, and the runtime is healthy again.
            state["fail"] = False
            clock[0] += WORKER.KanbanSync.BACKOFF_SECONDS + 1
            self.assertEqual(sync.sync_all(bridge, [_target()]), 1)
        self.assertNotIn(RUNTIME_ID, sync._retry_after)
        self.assertNotIn(RUNTIME_ID, sync._failures)


class KanbanWriteHealthTests(unittest.TestCase):
    """The write probe feeds runtime_instances.kanban_health for the Dashboard."""

    def test_ok_probe_patches_the_runtime_row(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        with mock.patch.object(WORKER.KanbanSync, "_probe_write", return_value=True):
            sync._report_write_health(bridge, _target())
        self.assertEqual(bridge.rest.call_args.args[0], "runtime_instances")
        payload = bridge.rest.call_args.kwargs["payload"]
        self.assertEqual(payload["kanban_health"], "ok")
        self.assertIn("kanban_health_checked_at", payload)

    def test_failed_probe_records_permission_repair_required(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        with mock.patch.object(WORKER.KanbanSync, "_probe_write", return_value=False):
            sync._report_write_health(bridge, _target())
        payload = bridge.rest.call_args.kwargs["payload"]
        self.assertEqual(payload["kanban_health"], "permission_repair_required")

    def test_unchanged_state_is_not_resent(self) -> None:
        sync = WORKER.KanbanSync()
        sync._write_health[RUNTIME_ID] = "ok"
        bridge = mock.Mock()
        with mock.patch.object(WORKER.KanbanSync, "_probe_write", return_value=True):
            sync._report_write_health(bridge, _target())
        bridge.rest.assert_not_called()

    def test_probe_runs_as_the_runtime_user(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout="", stderr="")
            self.assertTrue(sync._probe_write(_target()))
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ["docker", "exec"])
        self.assertIn("--user", command)
        self.assertIn("10000:10000", command)
        self.assertIn("write-probe", command[-1])


if __name__ == "__main__":
    unittest.main()


class TaskRunsSyncTests(unittest.TestCase):
    """Per-task run history mirroring behind the board sync."""

    RUN = {
        "id": 4, "profile": "fintech-pulse", "step_key": None, "status": "done",
        "outcome": "completed", "error": None, "worker_pid": None,
        "started_at": 1786074477, "ended_at": 1786075297,
        "summary": "Produced the digest.", "metadata": {},
    }

    def test_normalize_run_maps_cli_fields(self) -> None:
        run = WORKER.KanbanSync._normalize_run(self.RUN)
        self.assertEqual(run, {
            "run_ref": 4, "profile": "fintech-pulse", "status": "done",
            "outcome": "completed", "error": None, "summary": "Produced the digest.",
            "metadata": {}, "started_at": "1786074477", "finished_at": "1786075297",
        })

    def test_normalize_run_rejects_bad_refs(self) -> None:
        self.assertIsNone(WORKER.KanbanSync._normalize_run({"id": "x"}))
        self.assertIsNone(WORKER.KanbanSync._normalize_run({"id": -1}))
        self.assertIsNone(WORKER.KanbanSync._normalize_run("nope"))

    def test_runs_sync_keeps_latest_in_memory_without_mirroring(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        calls: list[dict] = []
        bridge.rest = mock.Mock(side_effect=lambda *a, **k: calls.append(k.get("payload")))
        with mock.patch.object(WORKER.KanbanSync, "read_run_snapshot", return_value={
            "t_abc123": [WORKER.KanbanSync._normalize_run(self.RUN)],
        }):
            sync._sync_runs(bridge, _target(workspace_mode="personal"),
                            [{"task_id": "t_abc123", "status": "done"}])
        # 2026-08-08: no runs/extras mirror — the bridge serves detail live
        # from the container. Only the in-memory latest_runs is kept for the
        # notification rails.
        self.assertEqual(calls, [])
        latest = sync.latest_runs[RUNTIME_ID]["t_abc123"]
        self.assertEqual(latest["run_ref"], 4)
        self.assertEqual(latest["outcome"], "completed")

    def test_runs_sync_covers_recent_archived_cards_in_memory(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        calls: list[dict] = []
        bridge.rest = mock.Mock(side_effect=lambda *a, **k: calls.append(k.get("payload")))
        with mock.patch.object(WORKER.KanbanSync, "read_run_snapshot", return_value={
            "t_abc123": [WORKER.KanbanSync._normalize_run(self.RUN)],
            "t_gone": [WORKER.KanbanSync._normalize_run(self.RUN)],
        }):
            sync._sync_runs(bridge, _target(workspace_mode="company"), [
                {"task_id": "t_abc123", "status": "done"},
                {"task_id": "t_gone", "status": "archived"},
            ])
        # Both the active and the recent archived card feed latest_runs; still
        # no Supabase mirror.
        self.assertEqual(calls, [])
        self.assertIn("t_gone", sync.latest_runs[RUNTIME_ID])

    def test_run_sync_http_failure_does_not_raise(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        bridge.rest = mock.Mock(side_effect=WORKER.HttpFailure(403))
        with mock.patch.object(WORKER.KanbanSync, "read_run_snapshot", return_value={
            "t_abc123": [WORKER.KanbanSync._normalize_run(self.RUN)],
            "t_gone": [WORKER.KanbanSync._normalize_run(self.RUN)],
        }):
            sync._sync_runs(bridge, _target(), [{"task_id": "t_abc123", "status": "done"}])

    def test_bad_task_id_never_reaches_argv(self) -> None:
        sync = WORKER.KanbanSync()
        self.assertIsNone(sync.read_runs(_target(), "t_abc; rm -rf /"))

    def test_block_reason_is_read_live_not_mirrored(self) -> None:
        """Why a card is blocked lives in the container; the bridge serves it."""
        sync = WORKER.KanbanSync()
        bridge = mock.Mock()
        with mock.patch.object(WORKER.KanbanSync, "read_task_detail", return_value={
            "runs": [], "block_kind": "needs_input", "block_reason": "which vendor?",
        }):
            detail = sync.read_task_detail(_target(), "t_abc123")
        self.assertEqual(detail["block_kind"], "needs_input")
        self.assertEqual(detail["block_reason"], "which vendor?")
        self.assertFalse(bridge.rest.called)

    def test_comment_and_event_normalization(self) -> None:
        comment = WORKER.KanbanSync._normalize_comment(
            {"author": "fintech-pulse", "body": "digest ready", "created_at": 1786074477}
        )
        self.assertEqual(comment["author"], "fintech-pulse")
        self.assertEqual(comment["body"], "digest ready")
        self.assertEqual(comment["created_at"], "2026-08-07T03:47:57Z")
        self.assertIsNone(WORKER.KanbanSync._normalize_comment({"author": "x", "body": "  "}))
        event = WORKER.KanbanSync._normalize_event(
            {"kind": "blocked", "payload": {"kind": "needs_input", "reason": "which vendor?"},
             "created_at": 1786074477, "run_id": 2}
        )
        self.assertEqual(event["kind"], "blocked")
        self.assertEqual(event["run_id"], 2)
        self.assertEqual(event["payload"]["reason"], "which vendor?")
        oversized = WORKER.KanbanSync._normalize_event(
            {"kind": "created", "payload": {"huge": "x" * 9000}, "created_at": 1786074477, "run_id": None}
        )
        self.assertLessEqual(len(oversized["payload"]["summary"]), 4000)


class BlockEventTests(unittest.TestCase):
    """`kanban list --json` has no block_kind; the event stream does."""

    @staticmethod
    def _detail(*events):
        return {"events": list(events)}

    def test_reads_kind_and_reason_from_the_newest_block(self) -> None:
        kind, reason = WORKER.KanbanSync._block_from_events(self._detail(
            {"kind": "blocked", "payload": {"kind": "transient", "reason": "old"}},
            {"kind": "blocked", "payload": {"kind": "needs_input", "reason": "which vendor?"}},
        ))
        self.assertEqual((kind, reason), ("needs_input", "which vendor?"))

    def test_an_unblock_after_the_block_clears_it(self) -> None:
        self.assertEqual(
            WORKER.KanbanSync._block_from_events(self._detail(
                {"kind": "blocked", "payload": {"kind": "needs_input", "reason": "which vendor?"}},
                {"kind": "unblocked", "payload": None},
            )),
            (None, None),
        )

    def test_missing_or_malformed_events_are_not_a_block(self) -> None:
        for payload in (None, {}, {"events": "nope"}, self._detail({"kind": "claimed"})):
            with self.subTest(payload=payload):
                self.assertEqual(WORKER.KanbanSync._block_from_events(payload), (None, None))

    def test_a_block_without_a_stated_reason_still_reports_its_kind(self) -> None:
        self.assertEqual(
            WORKER.KanbanSync._block_from_events(self._detail(
                {"kind": "blocked", "payload": {"kind": "capability", "reason": "  "}},
            )),
            ("capability", None),
        )


class TaskLinksTests(unittest.TestCase):
    """Dependency-edge reads behind the board sync (task_links has no CLI
    surface — verified against hermes-agent@1be70d6: neither `list --json`
    nor `_task_to_dict` serialises links)."""

    def test_parse_links_validates_shape_and_ids(self) -> None:
        edges = WORKER.KanbanSync.parse_links(json.dumps([
            ["t_parent", "t_child"],
            ["t_parent", "t_child"],          # duplicate
            ["t_loop", "t_loop"],             # self-loop
            ["bad id!", "t_child"],           # invalid id
            ["t_only_one"],                   # wrong arity
            "not-a-row",
            [None, "t_child"],
        ]))
        self.assertEqual(edges, [("t_parent", "t_child")])

    def test_parse_links_tolerates_garbage(self) -> None:
        self.assertEqual(WORKER.KanbanSync.parse_links("not json"), [])
        self.assertEqual(WORKER.KanbanSync.parse_links(""), [])
        self.assertEqual(WORKER.KanbanSync.parse_links(json.dumps({"a": 1})), [])

    def test_read_links_runs_a_readonly_query_in_the_container(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run", return_value=mock.Mock(
            returncode=0, stdout=json.dumps([["t_a", "t_b"]]), stderr="",
        )) as run:
            self.assertEqual(sync.read_links(_target()), [("t_a", "t_b")])
        command = run.call_args.args[0]
        self.assertEqual(command[1], "exec")
        self.assertIn("10000:10000", command)
        self.assertIn("mode=ro", command[-1])
        self.assertIn("task_links", command[-1])

    def test_read_links_failure_returns_none_not_empty(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run", return_value=mock.Mock(
            returncode=1, stdout="", stderr="boom",
        )):
            self.assertIsNone(sync.read_links(_target()))
        with mock.patch.object(WORKER.subprocess, "run", side_effect=OSError("no docker")):
            self.assertIsNone(sync.read_links(_target()))
        self.assertIsNone(sync.read_links(_target(container_ref=None)))

    def test_sync_all_keeps_last_good_edges_on_a_failed_read(self) -> None:
        with mock.patch.object(WORKER.KanbanSync, "_probe_write", return_value=True), \
                mock.patch.object(WORKER.KanbanSync, "_list_attachments", return_value=[]), \
                mock.patch.object(WORKER.KanbanSync, "_list_attachments_bulk", return_value={}):
            sync = WORKER.KanbanSync()
            bridge = mock.Mock()
            task = WORKER.KanbanSync._normalize(_cli_task())
            with mock.patch.object(WORKER.KanbanSync, "read_board", return_value=[task]), \
                    mock.patch.object(WORKER.KanbanSync, "read_links", return_value=[("t_a", "t_b")]):
                sync.sync_all(bridge, [_target()])
            self.assertEqual(sync.links[RUNTIME_ID], [("t_a", "t_b")])
            # A transient exec failure (None) must not blank the edges.
            with mock.patch.object(WORKER.KanbanSync, "read_board", return_value=[task]), \
                    mock.patch.object(WORKER.KanbanSync, "read_links", return_value=None):
                sync.sync_all(bridge, [_target()])
            self.assertEqual(sync.links[RUNTIME_ID], [("t_a", "t_b")])

    def test_task_id_list_filters_junk(self) -> None:
        self.assertEqual(
            WORKER.KanbanSync._task_id_list(["t_ok", "bad id!", 7, None, "t_two"]),
            ["t_ok", "t_two"],
        )
        self.assertEqual(WORKER.KanbanSync._task_id_list("t_not_a_list"), [])


class AttachmentListingTests(unittest.TestCase):
    def test_bulk_listing_is_one_exec_with_ids_on_stdin(self) -> None:
        sync = WORKER.KanbanSync()
        payload = {"t1": [{"name": "report.md", "size": 12, "modified_at": 1.0}]}
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout=json.dumps(payload) + "\n")
            listing = sync._list_attachments_bulk(_target(), ["t1", "t2", "../evil"])
        self.assertEqual(run.call_count, 1)
        args, kwargs = run.call_args
        self.assertEqual(json.loads(kwargs["input"]), ["t1", "t2"])
        self.assertNotIn("../evil", " ".join(args[0]))
        self.assertEqual(listing, {"t1": [{"name": "report.md", "size": 12, "modified_at": 1.0}]})

    def test_bulk_listing_ignores_ids_it_did_not_ask_for(self) -> None:
        sync = WORKER.KanbanSync()
        payload = {"t1": [{"name": "a.csv", "size": 1, "modified_at": None}], "zzz": [{"name": "x", "size": 1}]}
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout=json.dumps(payload))
            listing = sync._list_attachments_bulk(_target(), ["t1"])
        self.assertEqual(set(listing), {"t1"})

    def test_bulk_listing_survives_a_failed_exec(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=1, stdout="")
            self.assertEqual(sync._list_attachments_bulk(_target(), ["t1"]), {})
            run.return_value = mock.Mock(returncode=0, stdout="[]")
            self.assertEqual(sync._list_attachments_bulk(_target(), ["t1"]), {})
            run.side_effect = WORKER.subprocess.TimeoutExpired(cmd="docker", timeout=60)
            self.assertEqual(sync._list_attachments_bulk(_target(), ["t1"]), {})

    def test_attach_attachments_uses_the_bulk_path_once(self) -> None:
        sync = WORKER.KanbanSync()
        tasks = [{"task_id": "t1"}, {"task_id": "t2"}, {"task_id": "t3"}]
        with mock.patch.object(
            WORKER.KanbanSync, "_list_attachments_bulk",
            return_value={"t2": [{"name": "chart.png", "size": 5, "modified_at": 2.0}]},
        ) as bulk, mock.patch.object(WORKER.KanbanSync, "_list_attachments") as single:
            sync._attach_attachments(_target(), tasks)
        self.assertEqual(bulk.call_count, 1)
        self.assertEqual(single.call_count, 0)
        self.assertEqual(tasks[0]["attachments"], [])
        self.assertEqual(tasks[1]["attachments"][0]["name"], "chart.png")
        self.assertEqual(tasks[2]["attachments"], [])


class TaskExtrasTests(unittest.TestCase):
    def test_parse_keeps_known_fields_and_drops_junk(self) -> None:
        raw = json.dumps({
            "t_ok": {"body": "## Spec\nDo the thing", "consecutive_failures": 2, "last_failure_error": "503", "last_heartbeat_at": 1_700_000_000, "block_kind": "needs_input"},
            "t_bad": {"body": 7, "consecutive_failures": "x", "last_failure_error": "", "block_kind": "nope"},
            "../evil": {"body": "x"},
            "t_list": ["not", "a", "dict"],
        })
        parsed = WORKER.KanbanSync.parse_task_extras(raw)
        self.assertEqual(set(parsed), {"t_ok", "t_bad"})
        self.assertEqual(parsed["t_ok"]["body"], "## Spec\nDo the thing")
        self.assertEqual(parsed["t_ok"]["consecutive_failures"], 2)
        self.assertEqual(parsed["t_ok"]["block_kind"], "needs_input")
        self.assertTrue(parsed["t_ok"]["last_heartbeat_at"].startswith("2023-11-14"))
        self.assertEqual(parsed["t_bad"], {"swarm_planning": False, "body": None, "consecutive_failures": 0, "last_failure_error": None, "last_heartbeat_at": None, "block_kind": None, "block_reason": None})

    def test_parse_failed_read_is_none_not_empty(self) -> None:
        self.assertIsNone(WORKER.KanbanSync.parse_task_extras("null"))
        self.assertIsNone(WORKER.KanbanSync.parse_task_extras("not json"))
        self.assertEqual(WORKER.KanbanSync.parse_task_extras("{}"), {})

    def test_read_is_one_readonly_query(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(WORKER.subprocess, "run") as run:
            run.return_value = mock.Mock(returncode=0, stdout=json.dumps({"t1": {"body": "b"}}))
            extras = sync.read_task_extras(_target())
        self.assertEqual(run.call_count, 1)
        script = run.call_args[0][0][-1]
        self.assertIn("mode=ro", script)
        self.assertIn("select * from tasks", script)
        self.assertEqual(extras["t1"]["body"], "b")


class ChangeSignalTests(unittest.TestCase):
    def test_bump_increments_per_runtime(self) -> None:
        sync = WORKER.KanbanSync()
        self.assertEqual(sync.bump("r1"), 1)
        self.assertEqual(sync.bump("r1"), 2)
        self.assertEqual(sync.bump("r2"), 1)
        self.assertEqual(sync.versions, {"r1": 2, "r2": 1})

    def test_wait_returns_immediately_when_already_past_since(self) -> None:
        sync = WORKER.KanbanSync()
        sync.bump("r1")
        started = time.monotonic()
        self.assertEqual(sync.wait_for_change("r1", since=0, timeout=5), 1)
        self.assertLess(time.monotonic() - started, 0.5)

    def test_wait_times_out_with_current_version(self) -> None:
        sync = WORKER.KanbanSync()
        self.assertEqual(sync.wait_for_change("r1", since=0, timeout=0.05), 0)

    def test_wait_wakes_on_bump_from_another_thread(self) -> None:
        sync = WORKER.KanbanSync()
        got: list[int] = []

        def waiter() -> None:
            got.append(sync.wait_for_change("r1", since=0, timeout=5))

        thread = threading.Thread(target=waiter)
        thread.start()
        for _ in range(50):
            if sync._waiters:
                break
            time.sleep(0.01)
        self.assertTrue(sync.busy(), "a waiting Hub tab counts as busy")
        sync.bump("r1")
        thread.join(timeout=2)
        self.assertEqual(got, [1])
        self.assertFalse(sync.busy())

    def test_busy_reflects_running_cards_only(self) -> None:
        sync = WORKER.KanbanSync()
        sync.boards["r1"] = [{"task_id": "t1", "status": "done"}]
        self.assertFalse(sync.busy())
        # A card parked in "ready" (no dispatcher on that runtime, an assignee
        # that does not exist there) must not pin the busy cadence on forever.
        sync.boards["r1"].append({"task_id": "t2", "status": "ready"})
        self.assertFalse(sync.busy())
        sync.boards["r2"] = [{"task_id": "t3", "status": "running"}]
        self.assertTrue(sync.busy())


class LightSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        for name, value in (
            ("_probe_write", True), ("_list_attachments", []), ("_list_attachments_bulk", {}),
            ("read_links", None),
        ):
            patcher = mock.patch.object(WORKER.KanbanSync, name, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_light_pass_skips_run_sync_and_bumps_only_on_change(self) -> None:
        sync = WORKER.KanbanSync()
        rows = [{"task_id": "t1", "status": "running", "title": "x"}]
        with mock.patch.object(WORKER.KanbanSync, "read_board", return_value=rows), \
                mock.patch.object(WORKER.KanbanSync, "read_task_extras", return_value={"t1": {"body": "spec"}}), \
                mock.patch.object(WORKER.KanbanSync, "_sync_runs") as runs:
            sync.sync_all(mock.Mock(), [_target()], light=True)
            self.assertEqual(runs.call_count, 0)
            self.assertEqual(sync.versions.get(_target().runtime_id), 1)
            sync.sync_all(mock.Mock(), [_target()], light=True)
            self.assertEqual(sync.versions.get(_target().runtime_id), 1, "unchanged board must not bump")
            sync.sync_all(mock.Mock(), [_target()], light=False)
            self.assertEqual(runs.call_count, 1)
        self.assertEqual(sync.extras[_target().runtime_id]["t1"]["body"], "spec")

    def test_extras_change_alone_bumps(self) -> None:
        sync = WORKER.KanbanSync()
        rows = [{"task_id": "t1", "status": "ready", "title": "x"}]
        with mock.patch.object(WORKER.KanbanSync, "read_board", return_value=rows), \
                mock.patch.object(WORKER.KanbanSync, "read_task_extras", side_effect=[{"t1": {"consecutive_failures": 0}}, {"t1": {"consecutive_failures": 1}}]), \
                mock.patch.object(WORKER.KanbanSync, "_sync_runs"):
            sync.sync_all(mock.Mock(), [_target()], light=True)
            sync.sync_all(mock.Mock(), [_target()], light=True)
        self.assertEqual(sync.versions[_target().runtime_id], 2)

class NamedBoardReadSafetyTests(unittest.TestCase):
    def test_all_named_board_read_entrypoints_preflight_database_before_native_read(self):
        sync = WORKER.KanbanSync(board='research')
        calls = [
            ('read_board', ()), ('_show', ('t1',)), ('_log_tail', ('t1',)),
            ('read_task_extras', ()), ('read_links', ()), ('_running_task_heartbeats', ()),
            ('_list_attachments', ('t1',)), ('_list_attachments_bulk', (['t1'],)),
        ]
        for name, args in calls:
            with self.subTest(reader=name), mock.patch.object(WORKER.subprocess, 'run') as run:
                run.return_value = mock.Mock(returncode=1, stdout='', stderr='Board unavailable')
                getattr(sync, name)(_target(), *args)
                command = run.call_args.args[0]
                container_index = command.index(_target().container_ref)
                guard = command[container_index + 1:]
                self.assertEqual(guard[:2], ['python3', '-c'])
                self.assertIn('os.O_NOFOLLOW', guard[2])
                self.assertEqual(guard[3], sync.board_scope.database_path)

    def test_attachment_script_rejects_symlink_task_directory_and_file(self):
        import subprocess
        import sys
        import tempfile
        sync = WORKER.KanbanSync(board='research')
        with mock.patch.object(WORKER.subprocess, 'run') as run:
            run.return_value = mock.Mock(returncode=1, stdout='', stderr='')
            sync._list_attachments_bulk(_target(), ['t1', 't2'])
            script = run.call_args.args[0][-1]
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            attachments = root / 'attachments'
            attachments.mkdir()
            task = attachments / 't1'
            task.mkdir()
            (task / 'real.txt').write_text('safe')
            other = root / 'other'
            other.mkdir()
            (other / 'private.txt').write_text('other board')
            (task / 'linked.txt').symlink_to(other / 'private.txt')
            (attachments / 't2').symlink_to(other, target_is_directory=True)
            script = script.replace(sync.board_scope.directory + '/attachments', str(attachments))
            completed = subprocess.run([sys.executable, '-c', script], input='["t1", "t2"]',
                                       capture_output=True, text=True, timeout=5)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            payload = json.loads(completed.stdout)
            self.assertEqual(list(payload), ['t1'])
            self.assertEqual([file['name'] for file in payload['t1']], ['real.txt'])
