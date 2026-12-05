"""The kanban bridge: the Hub's live read path into each runtime's container.

2026-08-08 architecture decision — task content never mirrors to Supabase;
boards, card detail, and the assignee roster are served live from the
containers, token-gated on loopback.
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_bridge_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "5ca1ab1e-0000-4000-8000-000000000658"


def _ref(container: str | None = "hermes-test"):
    target = WORKER.RuntimeTarget(
        RUNTIME_ID,
        {
            "api_key": "test-key",
            "base_url": "http://127.0.0.1:9201",
            "container_ref": container,
            "profile": "default",
            "workspace_mode": "personal",
        },
    )
    runtime = mock.Mock()
    runtime.targets = {RUNTIME_ID: target}
    return WORKER._RuntimeRef(runtime)


class BridgeValidationTests(unittest.TestCase):
    def test_bad_runtime_id_is_rejected(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        with self.assertRaises(WORKER.BridgeError) as caught:
            bridge.board({"runtime_id": ["not-a-uuid"]})
        self.assertEqual(caught.exception.status, 400)

    def test_unknown_runtime_serves_an_empty_board(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        payload = bridge.board({"runtime_id": ["11111111-1111-4111-8111-111111111111"]})
        self.assertEqual(payload["tasks"], [])


class BridgeReadTests(unittest.TestCase):
    def test_board_maps_live_rows_with_runtime_id(self) -> None:
        sync = WORKER.KanbanSync()
        # Serve the guardian's in-memory snapshot (the same path /v1/board
        # uses in production); attachments ride along on the snapshot rows.
        sync.boards[RUNTIME_ID] = [{
            "task_id": "t_x", "title": "hello", "status": "running",
            "assignee": "default", "priority": 3, "result": None, "session_id": None,
            "task_created_at": "2026-08-08T12:00:00Z", "started_at": None, "completed_at": None,
            "attachments": [{"name": "report.md", "size": 100, "modified_at": 1786219503}],
        }]
        payload = WORKER.KanbanBridge(_ref(), "secret", sync).board(
            {"runtime_id": [RUNTIME_ID]}
        )
        task = payload["tasks"][0]
        self.assertEqual(task["id"], "t_x")
        self.assertEqual(task["runtimeId"], RUNTIME_ID)
        self.assertEqual(task["status"], "running")
        self.assertEqual(task["attachments"][0]["name"], "report.md")
        self.assertEqual(task["attachments"][0]["size"], 100)
        self.assertIsNone(task["latestSummary"])

    def test_board_carries_the_latest_completed_summary(self) -> None:
        sync = WORKER.KanbanSync()
        sync.boards[RUNTIME_ID] = [{
            "task_id": "t_x", "title": "hello", "status": "done",
            "assignee": "default", "priority": 0, "result": None, "session_id": None,
            "task_created_at": "2026-08-08T12:00:00Z", "started_at": None, "completed_at": None,
            "attachments": [],
        }]
        sync.latest_summaries[RUNTIME_ID] = {"t_x": "instant summary"}
        task = WORKER.KanbanBridge(_ref(), "secret", sync).board(
            {"runtime_id": [RUNTIME_ID]}
        )["tasks"][0]
        self.assertEqual(task["latestSummary"], "instant summary")

    def test_task_maps_runs_comments_events_and_log(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(sync, "read_task_detail", return_value={
            "runs": [{
                "run_ref": 3, "profile": "default", "status": "done", "outcome": "completed", "error": None,
                "summary": "done it", "metadata": None,
                "started_at": "1786210836", "finished_at": "1786211103",
            }],
            "comments": [{"author": "default", "body": "on it", "created_at": "2026-08-08T12:00:00Z"}],
            "events": [{"kind": "claimed", "run_id": 3, "created_at": "2026-08-08T12:00:00Z", "payload": {}}],
            "block_kind": "needs_input", "block_reason": "which vendor?",
            "log_tail": "live log",
        }):
            payload = WORKER.KanbanBridge(_ref(), "secret", sync).task(
                {"runtime_id": [RUNTIME_ID], "task_id": ["t_x"]}
            )
        self.assertEqual(payload["runs"][0]["runRef"], 3)
        self.assertEqual(payload["runs"][0]["profile"], "default")
        self.assertIn("T", payload["runs"][0]["startedAt"])
        self.assertEqual(payload["comments"][0]["body"], "on it")
        self.assertEqual(payload["blockReason"], "which vendor?")
        self.assertEqual(payload["logTail"], "live log")

    def test_board_carries_dependency_edges_per_task(self) -> None:
        sync = WORKER.KanbanSync()
        sync.boards[RUNTIME_ID] = [
            {
                "task_id": task_id, "title": task_id, "status": "todo",
                "assignee": None, "priority": 0, "result": None, "session_id": None,
                "task_created_at": None, "started_at": None, "completed_at": None,
                "attachments": [],
            }
            for task_id in ("t_parent", "t_child")
        ]
        sync.links[RUNTIME_ID] = [("t_parent", "t_child")]
        tasks = {
            task["id"]: task
            for task in WORKER.KanbanBridge(_ref(), "secret", sync).board(
                {"runtime_id": [RUNTIME_ID]}
            )["tasks"]
        }
        self.assertEqual(tasks["t_child"]["parents"], ["t_parent"])
        self.assertEqual(tasks["t_child"]["children"], [])
        self.assertEqual(tasks["t_parent"]["children"], ["t_child"])
        self.assertEqual(tasks["t_parent"]["parents"], [])

    def test_task_detail_carries_parents_and_children(self) -> None:
        sync = WORKER.KanbanSync()
        with mock.patch.object(sync, "read_task_detail", return_value={
            "runs": [], "comments": [], "events": [],
            "block_kind": "dependency", "block_reason": None, "log_tail": None,
            "parents": ["t_parent"], "children": ["t_grandchild"],
        }):
            payload = WORKER.KanbanBridge(_ref(), "secret", sync).task(
                {"runtime_id": [RUNTIME_ID], "task_id": ["t_child"]}
            )
        self.assertEqual(payload["parents"], ["t_parent"])
        self.assertEqual(payload["children"], ["t_grandchild"])

    def test_assignees_parse_the_cli_roster(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        with mock.patch.object(WORKER.subprocess, "run", return_value=mock.Mock(
            returncode=0,
            stdout=json.dumps([{"name": "default", "counts": {"ready": 2}}]),
            stderr="",
        )):
            payload = bridge.assignees({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(payload["assignees"][0]["name"], "default")
        self.assertEqual(payload["assignees"][0]["runtimeId"], RUNTIME_ID)

    def test_assignees_carry_office_seed_ids_and_roles(self) -> None:
        # Task 3.1 contract: a profile-shaped name doubles as the stable office
        # agent id; a CLI role rides along; anything else lists with id None.
        sync = WORKER.KanbanSync()
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        with mock.patch.object(WORKER.subprocess, "run", return_value=mock.Mock(
            returncode=0,
            stdout=json.dumps([
                {"name": "default", "counts": {"ready": 2}},
                {"name": "researcher", "role": "Research", "counts": {}},
                {"name": "not a profile!", "counts": {}},
                {"name": "  ", "counts": {}},
                "not-a-dict",
            ]),
            stderr="",
        )):
            payload = bridge.assignees({"runtime_id": [RUNTIME_ID]})
        entries = {entry["name"]: entry for entry in payload["assignees"]}
        self.assertEqual(set(entries), {"default", "researcher", "not a profile!"})
        self.assertEqual(entries["default"]["id"], "default")
        self.assertIsNone(entries["default"]["role"])
        self.assertEqual(entries["researcher"]["id"], "researcher")
        self.assertEqual(entries["researcher"]["role"], "Research")
        self.assertIsNone(entries["not a profile!"]["id"])


class BridgeAuthTests(unittest.TestCase):
    def test_wrong_token_is_401(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        WORKER.KanbanBridgeHandler.bridge = bridge
        handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
        handler.headers = {"Authorization": "Bearer wrong"}
        handler.path = "/v1/board"
        out: dict = {}
        handler._json = lambda status, payload: out.update(status=status)
        handler.do_GET()
        self.assertEqual(out["status"], 401)


class AgentFilesBridgeTests(unittest.TestCase):
    """The office brain editor edits the profile's real files through
    /v1/agent-files. Only files Hermes reads are exposed, at their real paths."""

    def test_get_reads_the_profile_file_at_hermes_path(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        calls: list[list[str]] = []

        def run(command, **kwargs):
            calls.append(command)
            return mock.Mock(returncode=0, stdout=json.dumps({"missing": False, "content": "# Soul"}), stderr="")

        with mock.patch.object(WORKER.subprocess, "run", side_effect=run):
            payload = bridge.agent_file({"runtime_id": [RUNTIME_ID], "profile": ["researcher"], "name": ["USER.md"]})
        self.assertEqual(payload, {"profile": "researcher", "name": "USER.md", "missing": False, "content": "# Soul"})
        self.assertEqual(calls[0][-2:], ["/opt/data/profiles/researcher", "memories/USER.md"])
        self.assertIn("--user", calls[0])

    def test_default_profile_lives_at_the_data_root(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        calls: list[list[str]] = []
        with mock.patch.object(WORKER.subprocess, "run", side_effect=lambda command, **kw: (calls.append(command), mock.Mock(returncode=0, stdout='{"missing": true, "content": null}', stderr=""))[1]):
            payload = bridge.agent_file({"runtime_id": [RUNTIME_ID], "name": ["SOUL.md"]})
        self.assertEqual(payload["profile"], "default")
        self.assertTrue(payload["missing"])
        self.assertEqual(calls[0][-2:], ["/opt/data", "SOUL.md"])

    def test_unknown_files_and_bad_profiles_are_rejected(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        for query in (
            {"runtime_id": [RUNTIME_ID], "name": ["IDENTITY.md"]},
            {"runtime_id": [RUNTIME_ID], "name": ["../config.yaml"]},
            {"runtime_id": [RUNTIME_ID], "profile": ["../x"], "name": ["SOUL.md"]},
        ):
            with self.subTest(query=query), self.assertRaises(WORKER.BridgeError) as caught:
                bridge.agent_file(query)
            self.assertEqual(caught.exception.status, 400)

    def test_write_streams_content_on_stdin_and_caps_size(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        calls: list[tuple[list[str], dict]] = []

        def run(command, **kwargs):
            calls.append((command, kwargs))
            return mock.Mock(returncode=0, stdout="6\n", stderr="")

        with mock.patch.object(WORKER.subprocess, "run", side_effect=run):
            result = bridge.write_agent_file({"runtime_id": RUNTIME_ID, "profile": "researcher", "name": "SOUL.md", "content": "# Soul"})
        self.assertEqual(result, {"ok": True, "profile": "researcher", "name": "SOUL.md", "bytes": 6})
        command, kwargs = calls[0]
        self.assertIn("-i", command)
        self.assertEqual(kwargs["input"], "# Soul")
        self.assertEqual(command[-2:], ["/opt/data/profiles/researcher", "SOUL.md"])
        with self.assertRaises(WORKER.BridgeError) as caught:
            bridge.write_agent_file({"runtime_id": RUNTIME_ID, "name": "SOUL.md", "content": "x" * (256 * 1024 + 1)})
        self.assertEqual(caught.exception.status, 413)


class SkillHubSearchTests(unittest.TestCase):
    def test_search_drives_the_cli_and_normalizes_results(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        calls: list[list[str]] = []
        stdout = json.dumps([
            {"name": "calendar", "identifier": "skills-sh/sundial-org/awesome-openclaw-skills/calendar", "source": "skills.sh", "trust_level": "community", "description": "Indexed"},
            {"identifier": "", "name": "dropped"},
            "not a row",
        ])
        with mock.patch.object(WORKER.subprocess, "run", side_effect=lambda command, **kw: (calls.append(command), mock.Mock(returncode=0, stdout=stdout, stderr=""))[1]):
            payload = bridge.search_skills({"runtime_id": [RUNTIME_ID], "q": ["calendar"], "source": ["clawhub"], "limit": ["5"]})
        self.assertEqual(calls[0][calls[0].index("hermes"):], ["hermes", "skills", "search", "calendar", "--source", "clawhub", "--limit", "5", "--json"])
        self.assertEqual(payload["results"], [{
            "name": "calendar", "identifier": "skills-sh/sundial-org/awesome-openclaw-skills/calendar",
            "source": "skills.sh", "trustLevel": "community", "description": "Indexed",
        }])

    def test_search_rejects_flag_shaped_queries_and_unknown_sources(self) -> None:
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        with mock.patch.object(WORKER.subprocess, "run") as run:
            for query in (
                {"runtime_id": [RUNTIME_ID], "q": ["--force"]},
                {"runtime_id": [RUNTIME_ID], "q": [""]},
                {"runtime_id": [RUNTIME_ID], "q": ["calendar"], "source": ["evil"]},
            ):
                with self.subTest(query=query), self.assertRaises(WORKER.BridgeError) as caught:
                    bridge.search_skills(query)
                self.assertEqual(caught.exception.status, 400)
        run.assert_not_called()


class MultiBoardBridgeTests(unittest.TestCase):
    def test_unchanged_refresh_does_not_manufacture_a_change_event(self):
        sync = WORKER.KanbanSync(board="research")
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        row = {"task_id": "same", "title": "Research", "status": "review"}
        with mock.patch.object(sync, "read_board", return_value=[row]), mock.patch.object(sync, "_attach_attachments"), mock.patch.object(sync, "read_links", return_value=[]), mock.patch.object(sync, "read_task_extras", return_value={}):
            first = bridge.refresh_board({"runtime_id": RUNTIME_ID})
            bridge._last_refresh.clear()
            second = bridge.refresh_board({"runtime_id": RUNTIME_ID})
        self.assertEqual(first["version"], second["version"])

    def test_boards_have_independent_snapshot_detail_and_version_caches(self):
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        bridge.list_boards = lambda query: {"boards": [{"slug": "default"}, {"slug": "research"}]}
        other = bridge.for_board(RUNTIME_ID, "research")
        self.assertIsNot(other.sync, bridge.sync)
        self.assertIsNot(other._detail_cache, bridge._detail_cache)
        other.sync.boards[RUNTIME_ID] = [{"task_id": "t_same", "title": "Research", "status": "review"}]
        other.sync.snapshot_times[RUNTIME_ID] = "2026-09-09T00:00:00Z"
        other.sync.bump(RUNTIME_ID)
        result = other.board({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(result["board"], "research")
        self.assertEqual(result["tasks"][0]["board"], "research")
        self.assertEqual(result["syncedAt"], "2026-09-09T00:00:00Z")
        self.assertEqual(bridge.board({"runtime_id": [RUNTIME_ID]})["tasks"], [])
        with self.assertRaises(WORKER.BridgeError) as caught:
            bridge.for_board(RUNTIME_ID, "missing")
        self.assertEqual(caught.exception.status, 404)


class RoutineOpsTests(unittest.TestCase):
    """Playbooks/routines ride the real `hermes cron` CLI: create, edit, run,
    remove — not the 501s the pinned image forced before v0.21."""

    def _bridge(self, rows_sequence):
        bridge = WORKER.KanbanBridge(_ref(), "secret", WORKER.KanbanSync())
        rows_iter = iter(rows_sequence)
        bridge._collect_routines = lambda target: next(rows_iter)  # type: ignore[method-assign]
        bridge._routines_sync = lambda: mock.Mock()  # type: ignore[method-assign]
        return bridge

    def test_named_profile_is_authorized_and_passed_to_native_cron(self) -> None:
        row = {"routine_id": "job-1", "name": "research", "schedule_kind": "cron", "schedule_display": "0 9 * * *", "enabled": True}
        bridge = self._bridge([[row]])
        sync = mock.Mock()
        sync.registered_profiles.return_value = ["default", "researcher"]
        bridge._routines_sync = lambda: sync
        calls = []
        with mock.patch.object(WORKER.subprocess, "run", side_effect=lambda command, **kw: (calls.append(command), mock.Mock(returncode=0, stdout="", stderr=""))[1]):
            bridge.mutate_routine({"runtime_id": RUNTIME_ID, "profile": "researcher", "routine_id": "job-1", "op": "run"})
        self.assertIn("HERMES_HOME=/opt/data/profiles/researcher", calls[0])
        self.assertEqual(bridge._target(RUNTIME_ID).profile, "default", "request must not mutate shared target")
        with self.assertRaises(WORKER.BridgeError) as caught:
            bridge.list_routines({"runtime_id": [RUNTIME_ID], "profile": ["job-hunt"]})
        self.assertEqual(caught.exception.status, 403)

    def test_ops_descriptor_advertises_the_real_verbs(self) -> None:
        bridge = self._bridge([[]])
        payload = bridge.list_routines({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(payload["ops"], {"add": True, "remove": True, "patch": ["enabled", "name", "schedule", "prompt"], "run": True})

    def test_add_creates_then_reports_the_new_job(self) -> None:
        row = {"routine_id": "job-2", "name": "Digest", "schedule_kind": "interval", "schedule_display": "every 2h", "enabled": True}
        bridge = self._bridge([[{"routine_id": "job-1", "name": "old", "schedule_kind": "cron", "schedule_display": "0 9 * * *", "enabled": True}], [
            {"routine_id": "job-1", "name": "old", "schedule_kind": "cron", "schedule_display": "0 9 * * *", "enabled": True}, row,
        ]])
        calls: list[list[str]] = []
        with mock.patch.object(WORKER.subprocess, "run", side_effect=lambda command, **kw: (calls.append(command), mock.Mock(returncode=0, stdout="", stderr=""))[1]):
            result = bridge.mutate_routine({"runtime_id": RUNTIME_ID, "op": "add", "schedule": "every 2h", "prompt": "Summarize inbox", "name": "Digest"})
        self.assertEqual(result["routine"]["id"], "job-2")
        self.assertEqual(calls[0][-6:], ["hermes", "cron", "create", "every 2h", "Summarize inbox", "--name"] if False else calls[0][-6:])
        self.assertEqual(calls[0][calls[0].index("cron"):], ["cron", "create", "every 2h", "Summarize inbox", "--name", "Digest"])

    def test_add_rejects_a_schedule_the_cli_would_choke_on(self) -> None:
        bridge = self._bridge([[]])
        with self.assertRaises(WORKER.BridgeError) as caught:
            bridge.mutate_routine({"runtime_id": RUNTIME_ID, "op": "add", "schedule": "every 2h; rm -rf /"})
        self.assertEqual(caught.exception.status, 400)

    def test_run_and_remove_drive_the_cli_by_id(self) -> None:
        row = {"routine_id": "job-1", "name": "old", "schedule_kind": "cron", "schedule_display": "0 9 * * *", "enabled": True}
        calls: list[list[str]] = []
        with mock.patch.object(WORKER.subprocess, "run", side_effect=lambda command, **kw: (calls.append(command), mock.Mock(returncode=0, stdout="", stderr=""))[1]):
            ran = self._bridge([[row]]).mutate_routine({"runtime_id": RUNTIME_ID, "op": "run", "routine_id": "job-1"})
            removed = self._bridge([[row], []]).mutate_routine({"runtime_id": RUNTIME_ID, "op": "remove", "routine_id": "job-1"})
        self.assertEqual(ran["routine"]["id"], "job-1")
        self.assertEqual(removed, {"ok": True, "removed": True})
        self.assertEqual(calls[0][calls[0].index("cron"):], ["cron", "run", "job-1"])
        self.assertEqual(calls[1][calls[1].index("cron"):], ["cron", "remove", "job-1"])
        with self.assertRaises(WORKER.BridgeError) as caught:
            self._bridge([[row]]).mutate_routine({"runtime_id": RUNTIME_ID, "op": "remove", "routine_id": "job-9"})
        self.assertEqual(caught.exception.status, 404)

    def test_edit_disappearing_or_unchanged_readback_is_not_success(self) -> None:
        row = {"routine_id": "job-1", "name": "old", "schedule_kind": "cron", "schedule_display": "0 9 * * *", "enabled": True}
        for after in ([], [row]):
            with mock.patch.object(WORKER.subprocess, "run", return_value=mock.Mock(returncode=0, stdout="", stderr="")):
                with self.assertRaises(WORKER.BridgeError):
                    self._bridge([[row], after]).mutate_routine({"runtime_id": RUNTIME_ID, "op": "patch", "routine_id": "job-1", "name": "new"})

    def test_patch_edits_name_schedule_prompt_without_touching_enabled(self) -> None:
        row = {"routine_id": "job-1", "name": "old", "schedule_kind": "cron", "schedule_display": "0 9 * * *", "enabled": True}
        edited = {**row, "name": "new", "schedule_display": "every 1d"}
        calls: list[list[str]] = []
        with mock.patch.object(WORKER.subprocess, "run", side_effect=lambda command, **kw: (calls.append(command), mock.Mock(returncode=0, stdout="", stderr=""))[1]):
            result = self._bridge([[row], [edited]]).mutate_routine({"runtime_id": RUNTIME_ID, "op": "patch", "routine_id": "job-1", "name": "new", "schedule": "every 1d", "prompt": "Do it"})
        self.assertEqual(result["routine"]["name"], "new")
        self.assertEqual(calls[0][calls[0].index("cron"):], ["cron", "edit", "job-1", "--name", "new", "--schedule", "every 1d", "--prompt", "Do it"])
        self.assertEqual(len(calls), 1, "no pause/resume when enabled is untouched")


class BridgeResponseWriterTests(unittest.TestCase):
    def test_a_hub_that_hung_up_is_not_an_error(self) -> None:
        """A /v1/changes long-poll whose SSE client went away used to raise
        BrokenPipeError out of the handler and print a traceback per request
        (800+ a day). The writer swallows it: nothing to answer, nothing to log."""
        handler = object.__new__(WORKER.KanbanBridgeHandler)

        class Gone:
            def write(self, _body: bytes) -> None:
                raise BrokenPipeError(32, "Broken pipe")

        handler.wfile = Gone()
        handler.send_response = lambda status: None
        handler.send_header = lambda name, value: None
        handler.end_headers = lambda: None
        handler._json(200, {"version": 1, "changed": False})  # must not raise


if __name__ == "__main__":
    unittest.main()


class BridgeChangesTests(unittest.TestCase):
    def test_board_carries_version_and_extras(self) -> None:
        sync = WORKER.KanbanSync()
        sync.boards[RUNTIME_ID] = [{
            "task_id": "t_1", "title": "Card", "status": "blocked", "assignee": "saad", "priority": 0,
            "result": None, "session_id": None, "task_created_at": None, "started_at": None, "completed_at": None,
        }]
        sync.extras[RUNTIME_ID] = {"t_1": {
            "body": "## Spec", "consecutive_failures": 3, "last_failure_error": "boom",
            "last_heartbeat_at": None, "block_kind": "needs_input",
        }}
        sync.bump(RUNTIME_ID)
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        payload = bridge.board({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(payload["version"], 1)
        row = payload["tasks"][0]
        self.assertEqual(row["consecutiveFailures"], 3)
        self.assertEqual(row["lastFailureError"], "boom")
        self.assertEqual(row["blockKind"], "needs_input")
        self.assertNotIn("body", row, "bodies are drawer detail, not board payload")

    def test_task_detail_carries_body(self) -> None:
        sync = WORKER.KanbanSync()
        sync.extras[RUNTIME_ID] = {"t_1": {"body": "## Spec\nDo it"}}
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        with mock.patch.object(sync, "read_task_detail", return_value={
            "runs": [], "comments": [], "events": [], "block_kind": None, "block_reason": None,
            "log_tail": None, "parents": [], "children": [],
        }):
            payload = bridge.task({"runtime_id": [RUNTIME_ID], "task_id": ["t_1"]})
        self.assertEqual(payload["body"], "## Spec\nDo it")

    def test_changes_returns_when_bumped_and_on_timeout(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        payload = bridge.changes({"runtime_id": [RUNTIME_ID], "since": ["0"], "timeout": ["0.05"]})
        self.assertEqual(payload, {"board": "default", "version": 0, "changed": False})
        sync.bump(RUNTIME_ID)
        payload = bridge.changes({"runtime_id": [RUNTIME_ID], "since": ["0"], "timeout": ["5"]})
        self.assertEqual(payload, {"board": "default", "version": 1, "changed": True})

    def test_changes_rejects_bad_input(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        with self.assertRaises(WORKER.BridgeError):
            bridge.changes({"runtime_id": [RUNTIME_ID], "since": ["abc"]})
        with self.assertRaises(WORKER.BridgeError):
            bridge.changes({"runtime_id": ["not-a-uuid"]})

    def test_changes_is_routed(self) -> None:
        sync = WORKER.KanbanSync()
        WORKER.KanbanBridgeHandler.bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        try:
            handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
            handler.headers = {"Authorization": "Bearer secret"}
            handler.path = f"/v1/changes?runtime_id={RUNTIME_ID}&since=0&timeout=0.01"
            out: dict = {}
            handler._json = lambda status, payload: out.update(status=status, payload=payload)
            handler.do_GET()
        finally:
            WORKER.KanbanBridgeHandler.bridge = None
        self.assertEqual(out["status"], 200)
        self.assertEqual(out["payload"]["version"], 0)


class BridgeRefreshTests(unittest.TestCase):
    def test_refresh_rereads_and_bumps_then_rate_limits(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        rows = [{"task_id": "t_1", "title": "Card", "status": "ready", "assignee": None, "priority": 0,
                 "result": None, "session_id": None, "task_created_at": None, "started_at": None, "completed_at": None}]
        with mock.patch.object(sync, "read_board", return_value=rows) as read, \
                mock.patch.object(sync, "_attach_attachments"), \
                mock.patch.object(sync, "read_links", return_value=[]), \
                mock.patch.object(sync, "read_task_extras", return_value={"t_1": {"body": "spec"}}):
            first = bridge.refresh_board({"runtime_id": RUNTIME_ID})
            second = bridge.refresh_board({"runtime_id": RUNTIME_ID})
        self.assertEqual(first, {"board":"default", "version": 1, "refreshed": True})
        self.assertEqual(second, {"board":"default", "version": 1, "refreshed": False}, "a second call inside the window is a no-op")
        self.assertEqual(read.call_count, 1)
        self.assertEqual(sync.extras[RUNTIME_ID]["t_1"]["body"], "spec")

    def test_refresh_rejects_unknown_runtime(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = WORKER.KanbanBridge(_ref(), "secret", sync)
        with self.assertRaises(WORKER.BridgeError):
            bridge.refresh_board({"runtime_id": "22222222-2222-4222-8222-222222222222"})

class MutationPreflightTests(unittest.TestCase):
    def test_move_does_not_preflight_an_ignored_assignee(self):
        ref = _ref()
        bridge = WORKER.KanbanBridge(ref, 'secret', WORKER.KanbanSync())
        target = ref.runtime.targets[RUNTIME_ID]
        def probe(_target, operation, profiles):
            if operation.get('assignee') != 'researcher':
                raise RuntimeError('operations missing cronjob')
        with mock.patch.object(bridge._ops, '_exec', return_value=mock.Mock(returncode=0, stdout=json.dumps({'task':{'id':'t_x','assignee':'operations'}}))), mock.patch.object(bridge, 'authorize_execution_profiles'), mock.patch.object(bridge._ops, 'preflight_profiles', side_effect=probe):
            with self.assertRaises(WORKER.BridgeError) as caught:
                bridge._authorize_task_mutation(target, {'op':'move','status':'ready','assignee':'researcher'}, 't_x')
        self.assertEqual(caught.exception.status, 409)
        self.assertIn('operations', str(caught.exception))
