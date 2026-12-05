"""/v1/activity on the kanban bridge: durable run history for the office audit log.

GET /v1/activity?runtime_id&limit=N serves recent task executions from the
guardian's in-memory board snapshot plus the newest run per task — the
container's kanban store is the durable source (the 2026-08-08 decision
retired the Supabase runs mirror, so no credentialed Supabase read is
involved). These tests pin the parameter validation, which cards count as
history, the outcome/error mapping, the recency ordering, the limit cap, and
the handler routing.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_activity_bridge", WORKER_PATH)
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


def _board_row(task_id: str, **overrides):
    row = {
        "task_id": task_id,
        "title": f"Task {task_id}",
        "status": "done",
        "assignee": "researcher",
        "priority": 0,
        "result": None,
        "session_id": None,
        "task_created_at": "2026-08-25T09:00:00+00:00",
        "started_at": "2026-08-25T10:00:00+00:00",
        "completed_at": "2026-08-25T10:05:00+00:00",
    }
    row.update(overrides)
    return row


def _bridge(boards=None, latest_runs=None):
    sync = WORKER.KanbanSync()
    if boards is not None:
        sync.boards[RUNTIME_ID] = boards
    if latest_runs is not None:
        sync.latest_runs[RUNTIME_ID] = latest_runs
    return WORKER.KanbanBridge(_ref(), "secret", sync)


class ActivityValidationTests(unittest.TestCase):
    def test_bad_runtime_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().activity({"runtime_id": ["nope"]})
        self.assertEqual(caught.exception.status, 400)

    def test_invalid_limit_is_400(self) -> None:
        for limit in ("zero", "0", "-1", "101"):
            with self.assertRaises(WORKER.BridgeError) as caught:
                _bridge().activity({"runtime_id": [RUNTIME_ID], "limit": [limit]})
            self.assertEqual(caught.exception.status, 400, limit)
            self.assertEqual(caught.exception.message, "invalid limit", limit)

    def test_unsynced_runtime_serves_an_empty_feed(self) -> None:
        # Same contract as /v1/board: no snapshot yet is not an error.
        payload = _bridge().activity({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(payload, {"activity": []})


class ActivityReadTests(unittest.TestCase):
    def test_entries_carry_the_board_row_and_latest_run(self) -> None:
        bridge = _bridge(
            boards=[_board_row("t_ok", session_id="agent:researcher:main")],
            latest_runs={"t_ok": {
                "run_ref": 3, "status": "completed", "outcome": "completed",
                "error": None,
            }},
        )
        payload = bridge.activity({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(payload["activity"], [{
            "id": "t_ok#3",
            "taskId": "t_ok",
            "runRef": 3,
            "title": "Task t_ok",
            "assignee": "researcher",
            "status": "completed",
            "outcome": "ok",
            "error": None,
            "startedAt": "2026-08-25T10:00:00+00:00",
            "finishedAt": "2026-08-25T10:05:00+00:00",
            "sessionId": "agent:researcher:main",
        }])

    def test_failed_and_cancelled_outcomes_read_as_error(self) -> None:
        for raw in ("failed", "error", "cancelled"):
            bridge = _bridge(
                boards=[_board_row("t_bad", status="blocked")],
                latest_runs={"t_bad": {
                    "run_ref": 1, "status": "failed", "outcome": raw,
                    "error": "boom",
                }},
            )
            entry = bridge.activity({"runtime_id": [RUNTIME_ID]})["activity"][0]
            self.assertEqual(entry["outcome"], "error", raw)
            self.assertEqual(entry["error"], "boom", raw)

    def test_a_running_task_has_no_outcome_yet(self) -> None:
        bridge = _bridge(
            boards=[_board_row("t_run", status="running", completed_at=None)],
            latest_runs={"t_run": {
                "run_ref": 0, "status": "running", "outcome": None, "error": None,
            }},
        )
        entry = bridge.activity({"runtime_id": [RUNTIME_ID]})["activity"][0]
        self.assertEqual(entry["status"], "running")
        self.assertIsNone(entry["outcome"])
        self.assertIsNone(entry["finishedAt"])

    def test_a_done_card_without_run_detail_still_reads_ok(self) -> None:
        bridge = _bridge(boards=[_board_row("t_done")])
        entry = bridge.activity({"runtime_id": [RUNTIME_ID]})["activity"][0]
        self.assertEqual(entry["id"], "t_done")
        self.assertIsNone(entry["runRef"])
        self.assertEqual(entry["status"], "done")
        self.assertEqual(entry["outcome"], "ok")

    def test_cards_that_never_ran_are_not_history(self) -> None:
        bridge = _bridge(boards=[
            _board_row("t_ready", status="ready", started_at=None, completed_at=None),
            _board_row("t_ran"),
        ])
        payload = bridge.activity({"runtime_id": [RUNTIME_ID]})
        self.assertEqual([e["taskId"] for e in payload["activity"]], ["t_ran"])

    def test_entries_sort_newest_touch_first(self) -> None:
        bridge = _bridge(boards=[
            _board_row("t_old", completed_at="2026-08-24T08:00:00+00:00"),
            _board_row(
                "t_live", status="running",
                started_at="2026-08-25T11:00:00+00:00", completed_at=None,
            ),
            _board_row("t_new", completed_at="2026-08-25T10:30:00+00:00"),
        ])
        payload = bridge.activity({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(
            [e["taskId"] for e in payload["activity"]],
            ["t_live", "t_new", "t_old"],
        )

    def test_limit_caps_the_feed_after_sorting(self) -> None:
        bridge = _bridge(boards=[
            _board_row("t_old", completed_at="2026-08-24T08:00:00+00:00"),
            _board_row("t_new", completed_at="2026-08-25T10:30:00+00:00"),
        ])
        payload = bridge.activity({"runtime_id": [RUNTIME_ID], "limit": ["1"]})
        self.assertEqual([e["taskId"] for e in payload["activity"]], ["t_new"])


class HandlerRoutingTests(unittest.TestCase):
    def _handler(self, token: str, path: str):
        handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
        handler.headers = {"Authorization": f"Bearer {token}"}
        handler.path = path
        out: dict = {}
        handler._json = lambda status, payload: out.update(status=status, payload=payload)
        return handler, out

    def test_get_routes_to_activity(self) -> None:
        bridge = _bridge()
        WORKER.KanbanBridgeHandler.bridge = bridge
        handler, out = self._handler("secret", f"/v1/activity?runtime_id={RUNTIME_ID}&limit=5")
        with mock.patch.object(bridge, "activity", return_value={"activity": []}) as activity:
            handler.do_GET()
        self.assertEqual(out["status"], 200)
        query = activity.call_args.args[0]
        self.assertEqual(query["runtime_id"], [RUNTIME_ID])
        self.assertEqual(query["limit"], ["5"])

    def test_bridge_errors_reach_the_client_as_json(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()
        handler, out = self._handler("secret", f"/v1/activity?runtime_id={RUNTIME_ID}&limit=0")
        handler.do_GET()
        self.assertEqual(out["status"], 400)
        self.assertEqual(out["payload"], {"error": "invalid limit"})

    def test_wrong_token_is_401(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()
        handler, out = self._handler("wrong", f"/v1/activity?runtime_id={RUNTIME_ID}")
        handler.do_GET()
        self.assertEqual(out["status"], 401)


if __name__ == "__main__":
    unittest.main()
