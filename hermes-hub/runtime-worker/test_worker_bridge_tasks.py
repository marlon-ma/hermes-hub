"""POST /v1/task on the kanban bridge: the office's direct task mutations.

The Supabase op queue stays for the dashboard; these tests cover the
synchronous write path — op validation, the exact `hermes kanban` argv each
op produces, CLI-failure mapping, and the bearer-token gate on do_POST.
"""
from __future__ import annotations

import importlib.util
import io
import json
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_task_mutations", WORKER_PATH)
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


def _bridge(sync=None, supabase=None):
    bridge = WORKER.KanbanBridge(
        _ref(), "secret", sync or WORKER.KanbanSync(), supabase=supabase
    )
    # These legacy tests exercise argv/response handling; authorization has
    # dedicated fail-closed tests below with the real guard.
    bridge._authorize_task_mutation = mock.Mock()
    return bridge


def _completed(returncode: int = 0, stdout: str = "", stderr: str = ""):
    return mock.Mock(returncode=returncode, stdout=stdout, stderr=stderr)


def _is_pid_probe(argv) -> bool:
    """The delete guard reads status/worker_pid straight from kanban.db."""
    return "python3" in argv and "-c" in argv


def _delete_run(overrides=None):
    """subprocess.run stand-in for delete: the pid probe finds no live row
    (JSON null), every other kanban call succeeds unless overridden by its
    3-element argv tail."""
    overrides = overrides or {}

    def fake_run(argv, **_kwargs):
        if _is_pid_probe(argv):
            return _completed(stdout="null")
        return overrides.get(tuple(argv[-3:])) or _completed(stdout="{}")

    return fake_run


CREATE_ECHO = json.dumps({
    "id": "t_new", "title": "Ship the office board", "status": "todo",
    "assignee": "default", "priority": 2, "result": None, "session_id": None,
    "created_at": 1786219503, "started_at": None, "completed_at": None,
})


class MutationValidationTests(unittest.TestCase):
    def test_bad_runtime_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({"runtime_id": "nope", "op": "create", "title": "x"})
        self.assertEqual(caught.exception.status, 400)

    def test_unknown_runtime_is_404(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({
                "runtime_id": "11111111-1111-4111-8111-111111111111",
                "op": "create", "title": "x",
            })
        self.assertEqual(caught.exception.status, 404)

    def test_unknown_op_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({"runtime_id": RUNTIME_ID, "op": "explode"})
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "unknown op")

    def test_non_dict_payload_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task(["not", "a", "dict"])
        self.assertEqual(caught.exception.status, 400)

    def test_create_without_title_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({"runtime_id": RUNTIME_ID, "op": "create"})
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "missing title")

    def test_move_without_task_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({"runtime_id": RUNTIME_ID, "op": "move", "to": "done"})
        self.assertEqual(caught.exception.status, 400)


class CreateTests(unittest.TestCase):
    def test_create_builds_the_cli_call_and_returns_the_card(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = _bridge(sync)
        with mock.patch.object(
            WORKER.subprocess, "run", return_value=_completed(stdout=CREATE_ECHO)
        ) as run, mock.patch.object(sync, "read_board", return_value=None):
            payload = bridge.mutate_task({
                "runtime_id": RUNTIME_ID, "op": "create",
                "title": "Ship the office board", "body": "the spec",
                "assignee": "default", "priority": 2, "triage": True,
            })
        argv = run.call_args.args[0]
        kanban = argv[argv.index("kanban") + 3:]
        self.assertEqual(kanban[0], "create")
        self.assertIn("--body", kanban)
        self.assertIn("--triage", kanban)
        self.assertEqual(kanban[kanban.index("--priority") + 1], "2")
        self.assertEqual(kanban[kanban.index("--created-by") + 1], "office")
        # Title rides after the `--` sentinel so it can never parse as a flag.
        self.assertEqual(kanban[-2:], ["--", "Ship the office board"])
        task = payload["task"]
        self.assertEqual(task["id"], "t_new")
        self.assertEqual(task["runtimeId"], RUNTIME_ID)
        self.assertEqual(task["status"], "todo")
        self.assertEqual(task["priority"], 2)

    def test_create_refreshes_the_board_snapshot(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = _bridge(sync)
        rows = [{"task_id": "t_new", "title": "x", "status": "todo"}]
        with mock.patch.object(
            WORKER.subprocess, "run", return_value=_completed(stdout=CREATE_ECHO)
        ), mock.patch.object(sync, "read_board", return_value=rows):
            bridge.mutate_task({"runtime_id": RUNTIME_ID, "op": "create", "title": "x"})
        self.assertEqual(sync.boards[RUNTIME_ID], rows)

    def test_cli_failure_maps_to_502_with_the_stderr_tail(self) -> None:
        bridge = _bridge()
        with mock.patch.object(
            WORKER.subprocess, "run",
            return_value=_completed(returncode=1, stderr="boom: no such assignee\n"),
        ):
            with self.assertRaises(WORKER.BridgeError) as caught:
                bridge.mutate_task({"runtime_id": RUNTIME_ID, "op": "create", "title": "x"})
        self.assertEqual(caught.exception.status, 502)
        self.assertIn("no such assignee", caught.exception.message)

    def test_invalid_priority_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({
                "runtime_id": RUNTIME_ID, "op": "create", "title": "x", "priority": "high",
            })
        self.assertEqual(caught.exception.status, 400)


class UpdateTests(unittest.TestCase):
    def test_update_assignee_runs_assign_and_reads_the_card_back(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = _bridge(sync)
        row = {
            "id": "t_x", "title": "hello", "status": "todo", "assignee": "alice",
            "priority": 0, "result": None, "session_id": None,
            "created_at": 1786219503, "started_at": None, "completed_at": None,
        }
        with mock.patch.object(
            WORKER.subprocess, "run", return_value=_completed()
        ) as run, mock.patch.object(sync, "read_board", return_value=None), \
                mock.patch.object(sync, "read_task_row", return_value=row):
            payload = bridge.mutate_task({
                "runtime_id": RUNTIME_ID, "op": "update",
                "task_id": "t_x", "assignee": "alice",
            })
        argv = run.call_args.args[0]
        self.assertEqual(argv[argv.index("kanban") + 3:], ["assign", "--", "t_x", "alice"])
        self.assertEqual(payload["task"]["assignee"], "alice")

    def test_update_title_is_rejected_as_unsupported(self) -> None:
        # The kanban CLI cannot edit a live card's title/body/priority; the
        # bridge must say so instead of faking success.
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({
                "runtime_id": RUNTIME_ID, "op": "update",
                "task_id": "t_x", "title": "new title",
            })
        self.assertEqual(caught.exception.status, 400)
        self.assertIn("unsupported update field", caught.exception.message)


class MoveTests(unittest.TestCase):
    def _move(self, sync, body, side_effect):
        bridge = _bridge(sync)
        with mock.patch.object(
            WORKER.subprocess, "run", side_effect=side_effect
        ) as run, mock.patch.object(sync, "read_board", return_value=None), \
                mock.patch.object(sync, "read_task_row", return_value=None):
            payload = bridge.mutate_task({
                "runtime_id": RUNTIME_ID, "op": "move", "task_id": "t_x", **body,
            })
        return payload, [call.args[0] for call in run.call_args_list]

    def test_move_to_blocked_uses_block_with_a_kind(self) -> None:
        _, calls = self._move(
            WORKER.KanbanSync(), {"to": "blocked", "note": "which vendor?"}, [_completed()]
        )
        kanban = calls[0][calls[0].index("kanban") + 3:]
        self.assertEqual(kanban, ["block", "--kind", "needs_input", "--", "t_x", "which vendor?"])

    def test_move_to_done_carries_the_note_as_result(self) -> None:
        _, calls = self._move(
            WORKER.KanbanSync(), {"to": "done", "note": "shipped"}, [_completed()]
        )
        kanban = calls[0][calls[0].index("kanban") + 3:]
        self.assertEqual(kanban, ["complete", "--result", "shipped", "--", "t_x"])

    def test_move_to_scheduled_parks_the_card(self) -> None:
        _, calls = self._move(WORKER.KanbanSync(), {"to": "scheduled"}, [_completed()])
        kanban = calls[0][calls[0].index("kanban") + 3:]
        self.assertEqual(kanban, ["schedule", "--", "t_x"])

    def test_move_to_ready_unblocks_a_blocked_card(self) -> None:
        _, calls = self._move(WORKER.KanbanSync(), {"to": "ready"}, [_completed()])
        kanban = calls[0][calls[0].index("kanban") + 3:]
        self.assertEqual(kanban, ["unblock", "--", "t_x"])

    def test_move_to_ready_falls_back_to_promote_for_a_todo_card(self) -> None:
        _, calls = self._move(
            WORKER.KanbanSync(), {"to": "ready"},
            [
                _completed(returncode=1, stderr="cannot unblock t_x (not blocked/scheduled?)\n"),
                _completed(),
            ],
        )
        kanban = calls[1][calls[1].index("kanban") + 3:]
        self.assertEqual(kanban, ["promote", "--", "t_x"])

    def test_move_with_an_invalid_target_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({
                "runtime_id": RUNTIME_ID, "op": "move", "task_id": "t_x", "to": "limbo",
            })
        self.assertEqual(caught.exception.status, 400)

    def test_move_with_an_invalid_block_kind_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({
                "runtime_id": RUNTIME_ID, "op": "move", "task_id": "t_x",
                "to": "blocked", "block_kind": "vibes",
            })
        self.assertEqual(caught.exception.status, 400)


class CommentTests(unittest.TestCase):
    def test_comment_builds_the_cli_call_and_answers_ok(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = _bridge(sync)
        with mock.patch.object(
            WORKER.subprocess, "run", return_value=_completed()
        ) as run:
            payload = bridge.mutate_task({
                "runtime_id": RUNTIME_ID, "op": "comment",
                "task_id": "t_x", "body": "Looks good, ship it.",
            })
        self.assertEqual(payload, {"ok": True})
        self.assertEqual(run.call_count, 1)
        argv = run.call_args.args[0]
        kanban = argv[argv.index("kanban") + 3:]
        self.assertEqual(
            kanban,
            ["comment", "--author", "office", "--", "t_x", "Looks good, ship it."],
        )

    def test_comment_without_body_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({
                "runtime_id": RUNTIME_ID, "op": "comment", "task_id": "t_x",
            })
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "missing body")

    def test_comment_without_task_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_task({
                "runtime_id": RUNTIME_ID, "op": "comment", "body": "hello",
            })
        self.assertEqual(caught.exception.status, 400)

    def test_comment_invalidates_the_detail_cache(self) -> None:
        # The comment lands in `kanban show` (the detail payload), so the
        # cached detail for the card must not outlive the write.
        bridge = _bridge()
        bridge._detail_cache[(RUNTIME_ID, "t_x")] = (0.0, {"stale": True})
        with mock.patch.object(WORKER.subprocess, "run", return_value=_completed()):
            bridge.mutate_task({
                "runtime_id": RUNTIME_ID, "op": "comment",
                "task_id": "t_x", "body": "fresh",
            })
        self.assertNotIn((RUNTIME_ID, "t_x"), bridge._detail_cache)

    def test_cli_failure_maps_to_502_with_the_stderr_tail(self) -> None:
        bridge = _bridge()
        with mock.patch.object(
            WORKER.subprocess, "run",
            return_value=_completed(returncode=1, stderr="no such task: t_x\n"),
        ):
            with self.assertRaises(WORKER.BridgeError) as caught:
                bridge.mutate_task({
                    "runtime_id": RUNTIME_ID, "op": "comment",
                    "task_id": "t_x", "body": "hello",
                })
        self.assertEqual(caught.exception.status, 502)
        self.assertIn("no such task", caught.exception.message)


class DeleteTests(unittest.TestCase):
    def test_delete_stops_the_worker_then_archives_then_purges(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = _bridge(sync)
        with mock.patch.object(
            WORKER.subprocess, "run", side_effect=_delete_run()
        ) as run, mock.patch.object(sync, "read_board", return_value=None):
            payload = bridge.mutate_task({
                "runtime_id": RUNTIME_ID, "op": "delete", "task_id": "t_x",
            })
        self.assertEqual(payload, {"ok": True})
        tails = [call.args[0][-3:] for call in run.call_args_list]
        # The orphan-worker guard reads the live pid from kanban.db first
        # (no row → nothing to stop); then archive + purge.
        self.assertTrue(any(_is_pid_probe(call.args[0]) for call in run.call_args_list))
        self.assertIn(["archive", "--", "t_x"], tails)
        self.assertIn(["archive", "--rm", "t_x"], tails)

    def test_delete_tolerates_an_already_archived_card(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = _bridge(sync)

        fake_run = _delete_run({
            ("archive", "--", "t_x"): _completed(returncode=1, stderr="cannot archive t_x\n"),
        })

        with mock.patch.object(WORKER.subprocess, "run", side_effect=fake_run), \
                mock.patch.object(sync, "read_board", return_value=None):
            payload = bridge.mutate_task({
                "runtime_id": RUNTIME_ID, "op": "delete", "task_id": "t_x",
            })
        self.assertEqual(payload, {"ok": True})

    def test_delete_surfaces_a_failed_purge(self) -> None:
        sync = WORKER.KanbanSync()
        bridge = _bridge(sync)

        fake_run = _delete_run({
            ("archive", "--rm", "t_x"): _completed(
                returncode=1, stderr="cannot delete t_x (must already be archived)\n"
            ),
        })

        with mock.patch.object(WORKER.subprocess, "run", side_effect=fake_run):
            with self.assertRaises(WORKER.BridgeError) as caught:
                bridge.mutate_task({
                    "runtime_id": RUNTIME_ID, "op": "delete", "task_id": "t_x",
                })
        self.assertEqual(caught.exception.status, 502)


class PresenceTests(unittest.TestCase):
    """POST /v1/presence: office chat activity relayed into
    agent_presence_snapshots via the upsert_runtime_agent_presence RPC."""

    def _payload(self, **overrides):
        payload = {
            "runtime_id": RUNTIME_ID,
            "agent_id": "researcher",
            "status": "working",
            "summary": "In an office chat",
        }
        payload.update(overrides)
        return payload

    def test_bad_runtime_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().report_presence(self._payload(runtime_id="nope"))
        self.assertEqual(caught.exception.status, 400)

    def test_unknown_runtime_is_404(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().report_presence(
                self._payload(runtime_id="11111111-1111-4111-8111-111111111111")
            )
        self.assertEqual(caught.exception.status, 404)

    def test_non_profile_agent_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase=mock.Mock()).report_presence(
                self._payload(agent_id="not a profile!")
            )
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "invalid agent id")

    def test_unknown_status_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase=mock.Mock()).report_presence(self._payload(status="napping"))
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "invalid status")

    def test_missing_supabase_is_503(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().report_presence(self._payload())
        self.assertEqual(caught.exception.status, 503)

    def test_upsert_rides_the_rpc_with_the_mapped_status(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"matched": True}
        payload = _bridge(supabase=supabase).report_presence(self._payload())
        self.assertEqual(payload, {"ok": True, "changed": True, "matched": True})
        self.assertEqual(
            supabase.rest.call_args.args[0], "rpc/upsert_runtime_agent_presence"
        )
        self.assertEqual(supabase.rest.call_args.kwargs["method"], "POST")
        self.assertEqual(
            supabase.rest.call_args.kwargs["payload"],
            {
                "target_runtime_id": RUNTIME_ID,
                "target_agent": "researcher",
                "target_status": "working",
                "target_summary": "In an office chat",
            },
        )

    def test_office_statuses_map_onto_snapshot_statuses(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"matched": True}
        bridge = _bridge(supabase=supabase)
        for office, snapshot in (
            ("idle", "ready"), ("meeting", "waiting"), ("error", "needs_you"),
        ):
            bridge.report_presence(self._payload(status=office, summary=None))
            self.assertEqual(
                supabase.rest.call_args.kwargs["payload"]["target_status"], snapshot
            )

    def test_name_serves_as_the_agent_id_fallback(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"matched": True}
        _bridge(supabase=supabase).report_presence({
            "runtime_id": RUNTIME_ID, "name": "default", "status": "working",
        })
        self.assertEqual(
            supabase.rest.call_args.kwargs["payload"]["target_agent"], "default"
        )

    def test_duplicate_statuses_are_deduped(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"matched": True}
        bridge = _bridge(supabase=supabase)
        first = bridge.report_presence(self._payload())
        second = bridge.report_presence(self._payload())
        self.assertEqual(first["changed"], True)
        self.assertEqual(second, {"ok": True, "changed": False})
        self.assertEqual(supabase.rest.call_count, 1)
        # A transition writes again.
        bridge.report_presence(self._payload(status="idle", summary=None))
        self.assertEqual(supabase.rest.call_count, 2)

    def test_a_failed_upsert_is_502_and_is_not_cached(self) -> None:
        supabase = mock.Mock()
        supabase.rest.side_effect = [RuntimeError("boom"), {"matched": True}]
        bridge = _bridge(supabase=supabase)
        with self.assertRaises(WORKER.BridgeError) as caught:
            bridge.report_presence(self._payload())
        self.assertEqual(caught.exception.status, 502)
        # The failure must not poison the dedupe cache: the retry still writes.
        retry = bridge.report_presence(self._payload())
        self.assertEqual(retry["changed"], True)
        self.assertEqual(supabase.rest.call_count, 2)

    def test_unmatched_agents_are_ok_but_unmatched(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"matched": False}
        payload = _bridge(supabase=supabase).report_presence(self._payload())
        self.assertEqual(payload, {"ok": True, "changed": True, "matched": False})


class HandlerPostTests(unittest.TestCase):
    def _handler(self, token: str, path: str = "/v1/task", body: bytes = b"{}"):
        handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
        handler.headers = {
            "Authorization": f"Bearer {token}",
            "Content-Length": str(len(body)),
        }
        handler.path = path
        handler.rfile = io.BytesIO(body)
        out: dict = {}
        handler._json = lambda status, payload: out.update(status=status, payload=payload)
        return handler, out

    def test_wrong_token_is_401(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()
        handler, out = self._handler("wrong")
        handler.do_POST()
        self.assertEqual(out["status"], 401)

    def test_unknown_path_is_404(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()
        handler, out = self._handler("secret", path="/v1/nope")
        handler.do_POST()
        self.assertEqual(out["status"], 404)

    def test_malformed_json_is_400(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()
        handler, out = self._handler("secret", body=b"{not json")
        handler.do_POST()
        self.assertEqual(out["status"], 400)

    def test_valid_post_reaches_mutate_task(self) -> None:
        bridge = _bridge()
        WORKER.KanbanBridgeHandler.bridge = bridge
        body = json.dumps({
            "runtime_id": RUNTIME_ID, "op": "delete", "task_id": "t_x",
        }).encode()
        handler, out = self._handler("secret", body=body)
        with mock.patch.object(bridge, "mutate_task", return_value={"ok": True}) as mutate:
            handler.do_POST()
        self.assertEqual(out["status"], 200)
        self.assertEqual(out["payload"], {"ok": True})
        self.assertEqual(mutate.call_args.args[0]["op"], "delete")

    def test_presence_post_reaches_report_presence(self) -> None:
        bridge = _bridge()
        WORKER.KanbanBridgeHandler.bridge = bridge
        body = json.dumps({
            "runtime_id": RUNTIME_ID, "agent_id": "researcher", "status": "working",
        }).encode()
        handler, out = self._handler("secret", path="/v1/presence", body=body)
        with mock.patch.object(
            bridge, "report_presence", return_value={"ok": True, "changed": True}
        ) as report:
            handler.do_POST()
        self.assertEqual(out["status"], 200)
        self.assertEqual(out["payload"], {"ok": True, "changed": True})
        self.assertEqual(report.call_args.args[0]["status"], "working")


if __name__ == "__main__":
    unittest.main()


class DirectExecutionAuthorizationTests(unittest.TestCase):
    def test_roster_revocation_or_missing_service_prevents_mutation(self):
        for rows in ([], None):
            supabase=mock.Mock();supabase.rest.return_value=rows
            bridge=WORKER.KanbanBridge(_ref(),"secret",WORKER.KanbanSync(),supabase=supabase)
            bridge._ops.execution_profiles=mock.Mock(return_value=["revoked"])
            with mock.patch.object(bridge,"_create_task") as create:
                with self.assertRaises(WORKER.BridgeError):bridge.mutate_task({"runtime_id":RUNTIME_ID,"op":"create","title":"x","assignee":"revoked"})
                create.assert_not_called()

    def test_active_roster_is_exact_and_uses_execution_rpc(self):
        supabase=mock.Mock();supabase.rest.return_value=[{"profile":"researcher","status":"active"},{"profile":"archived","status":"archived"}]
        bridge=WORKER.KanbanBridge(_ref(),"secret",WORKER.KanbanSync(),supabase=supabase)
        bridge.authorize_execution_profiles(bridge._target(RUNTIME_ID),["researcher"])
        with self.assertRaises(WORKER.BridgeError):bridge.authorize_execution_profiles(bridge._target(RUNTIME_ID),["archived"])
        self.assertEqual(supabase.rest.call_args.args[0],"rpc/list_runtime_execution_profiles")
