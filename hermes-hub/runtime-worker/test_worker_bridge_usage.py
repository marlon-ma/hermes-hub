"""/v1/usage on the kanban bridge: the office spend chart reads the hub's numbers.

GET /v1/usage?runtime_id&days=N sums the hub's model_usage_rollups rows (the
same table the dashboard spend meter reads) into one entry per day, via the
worker's own credentialed Supabase session. These tests pin the query, the
per-day aggregation across provider/model rows, the null-cost semantics
(unpriced is not free), the parameter validation, and the handler routing.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_usage_bridge", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "5ca1ab1e-0000-4000-8000-000000000658"

ROLLUP_ROWS = [
    {
        "day": "2026-08-24", "requests": 4, "prompt_tokens": 1000,
        "completion_tokens": 200, "unmetered_requests": 0, "est_cost_usd": 0.25,
    },
    {
        # Second provider/model cell on the same day: must fold into one entry.
        "day": "2026-08-24", "requests": 2, "prompt_tokens": 500,
        "completion_tokens": 100, "unmetered_requests": 1, "est_cost_usd": "0.05",
    },
    {
        # A day where no model had a price-map entry: cost stays null.
        "day": "2026-08-25", "requests": 3, "prompt_tokens": None,
        "completion_tokens": None, "unmetered_requests": 3, "est_cost_usd": None,
    },
]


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


def _bridge(supabase=None):
    return WORKER.KanbanBridge(
        _ref(), "secret", WORKER.KanbanSync(), supabase=supabase, routines=None,
    )


class UsageValidationTests(unittest.TestCase):
    def test_bad_runtime_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).usage({"runtime_id": ["nope"]})
        self.assertEqual(caught.exception.status, 400)

    def test_unknown_runtime_is_404(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).usage(
                {"runtime_id": ["11111111-1111-4111-8111-111111111111"]}
            )
        self.assertEqual(caught.exception.status, 404)

    def test_missing_supabase_is_503(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().usage({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(caught.exception.message, "usage not configured")

    def test_invalid_days_is_400(self) -> None:
        for days in ("zero", "0", "-3", "91"):
            with self.assertRaises(WORKER.BridgeError) as caught:
                _bridge(mock.Mock()).usage({"runtime_id": [RUNTIME_ID], "days": [days]})
            self.assertEqual(caught.exception.status, 400, days)
            self.assertEqual(caught.exception.message, "invalid days", days)


class UsageReadTests(unittest.TestCase):
    def _usage(self, rows, query_extra=None):
        supabase = mock.Mock()
        supabase.rest.return_value = rows
        payload = _bridge(supabase).usage(
            {"runtime_id": [RUNTIME_ID], **(query_extra or {})}
        )
        return payload, supabase.rest

    def test_query_targets_the_runtime_rollup_rows(self) -> None:
        _, rest = self._usage([], query_extra={"days": ["7"]})
        self.assertEqual(rest.call_args.args, ("model_usage_rollups",))
        query = dict(rest.call_args.kwargs["query"])
        self.assertEqual(query["runtime_id"], f"eq.{RUNTIME_ID}")
        self.assertEqual(query["order"], "day.asc")
        self.assertIn("est_cost_usd", query["select"])
        # A 7-day window anchored on today: gte six days back.
        start = (WORKER.datetime.now(WORKER.UTC).date() - WORKER.timedelta(days=6)).isoformat()
        self.assertEqual(query["day"], f"gte.{start}")

    def test_default_window_is_30_days(self) -> None:
        _, rest = self._usage([])
        start = (WORKER.datetime.now(WORKER.UTC).date() - WORKER.timedelta(days=29)).isoformat()
        self.assertEqual(dict(rest.call_args.kwargs["query"])["day"], f"gte.{start}")

    def test_rows_fold_into_one_entry_per_day(self) -> None:
        payload, _ = self._usage(ROLLUP_ROWS)
        self.assertEqual(len(payload["days"]), 2)
        first, second = payload["days"]
        self.assertEqual(first["day"], "2026-08-24")
        self.assertEqual(first["requests"], 6)
        self.assertEqual(first["promptTokens"], 1500)
        self.assertEqual(first["completionTokens"], 300)
        self.assertEqual(first["unmeteredRequests"], 1)
        # 0.25 (number) + "0.05" (numeric-as-string): both count.
        self.assertEqual(first["estCostUsd"], 0.3)
        self.assertEqual(second["day"], "2026-08-25")
        self.assertEqual(second["requests"], 3)
        self.assertEqual(second["promptTokens"], 0)
        self.assertIsNone(second["estCostUsd"], "unpriced day stays null, not 0")

    def test_days_come_back_sorted_ascending(self) -> None:
        payload, _ = self._usage(list(reversed(ROLLUP_ROWS)))
        self.assertEqual([entry["day"] for entry in payload["days"]], [
            "2026-08-24", "2026-08-25",
        ])

    def test_no_rows_is_an_empty_list_not_an_error(self) -> None:
        payload, _ = self._usage([])
        self.assertEqual(payload, {"days": []})

    def test_malformed_rows_are_dropped_not_crashed_on(self) -> None:
        payload, _ = self._usage([
            "not a row",
            {"no": "day"},
            {"day": "2026-08-25", "requests": "many", "est_cost_usd": "free"},
        ])
        self.assertEqual(payload["days"], [{
            "day": "2026-08-25", "requests": 0, "promptTokens": 0,
            "completionTokens": 0, "unmeteredRequests": 0, "estCostUsd": None,
        }])

    def test_a_failed_read_is_502(self) -> None:
        supabase = mock.Mock()
        supabase.rest.side_effect = WORKER.HttpFailure(500)
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase).usage({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 502)
        self.assertEqual(caught.exception.message, "usage unreadable")

    def test_a_non_list_response_is_502(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"error": "surprise"}
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase).usage({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 502)


class HandlerRoutingTests(unittest.TestCase):
    def _handler(self, token: str, path: str):
        handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
        handler.headers = {"Authorization": f"Bearer {token}"}
        handler.path = path
        out: dict = {}
        handler._json = lambda status, payload: out.update(status=status, payload=payload)
        return handler, out

    def test_get_routes_to_usage(self) -> None:
        bridge = _bridge(mock.Mock())
        WORKER.KanbanBridgeHandler.bridge = bridge
        handler, out = self._handler("secret", f"/v1/usage?runtime_id={RUNTIME_ID}&days=7")
        with mock.patch.object(bridge, "usage", return_value={"days": []}) as usage:
            handler.do_GET()
        self.assertEqual(out["status"], 200)
        query = usage.call_args.args[0]
        self.assertEqual(query["runtime_id"], [RUNTIME_ID])
        self.assertEqual(query["days"], ["7"])

    def test_bridge_errors_reach_the_client_as_json(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()  # no supabase -> 503
        handler, out = self._handler("secret", f"/v1/usage?runtime_id={RUNTIME_ID}")
        handler.do_GET()
        self.assertEqual(out["status"], 503)
        self.assertEqual(out["payload"], {"error": "usage not configured"})

    def test_wrong_token_is_401(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge(mock.Mock())
        handler, out = self._handler("wrong", f"/v1/usage?runtime_id={RUNTIME_ID}")
        handler.do_GET()
        self.assertEqual(out["status"], 401)


if __name__ == "__main__":
    unittest.main()
