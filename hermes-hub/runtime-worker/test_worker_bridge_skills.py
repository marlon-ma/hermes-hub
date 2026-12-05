"""/v1/skills on the kanban bridge: the office marketplace reads the runtime's skills.

GET /v1/skills?runtime_id serves the installed-skill inventory the hub's
Skills page already shows — personal_skills_mirror rows (kept fresh by
PersonalMirror.mirror_skills), read through the worker's own credentialed
Supabase session. These tests pin the query, the row mapping ({key, name,
description, enabled, source}), the malformed-row handling, the parameter
validation, and the handler routing.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_skills_bridge", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "5ca1ab1e-0000-4000-8000-000000000658"

MIRROR_ROWS = [
    {
        "name": "composio", "description": "Connected-app actions.",
        "source": "hub", "enabled": True,
    },
    {
        "name": "kanban", "description": None,
        "source": "builtin", "enabled": False,
    },
    {
        "name": "meeting-notes", "description": "",
        "source": "local", "enabled": True,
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


class SkillsValidationTests(unittest.TestCase):
    def test_bad_runtime_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).skills({"runtime_id": ["nope"]})
        self.assertEqual(caught.exception.status, 400)

    def test_missing_runtime_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).skills({})
        self.assertEqual(caught.exception.status, 400)

    def test_unknown_runtime_is_404(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).skills(
                {"runtime_id": ["11111111-1111-4111-8111-111111111111"]}
            )
        self.assertEqual(caught.exception.status, 404)

    def test_missing_supabase_is_503(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().skills({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(caught.exception.message, "skills not configured")


class SkillsReadTests(unittest.TestCase):
    def _skills(self, rows):
        supabase = mock.Mock()
        supabase.rest.return_value = rows
        payload = _bridge(supabase).skills({"runtime_id": [RUNTIME_ID]})
        return payload, supabase.rest

    def test_query_targets_the_runtime_mirror_rows(self) -> None:
        _, rest = self._skills([])
        self.assertEqual(rest.call_args.args, ("personal_skills_mirror",))
        query = dict(rest.call_args.kwargs["query"])
        self.assertEqual(query["runtime_id"], f"eq.{RUNTIME_ID}")
        self.assertEqual(query["order"], "name.asc")
        self.assertEqual(query["select"], "name,description,source,enabled")

    def test_rows_map_to_the_office_inventory_shape(self) -> None:
        payload, _ = self._skills(MIRROR_ROWS)
        self.assertEqual(payload["skills"], [
            {
                "key": "composio", "name": "composio",
                "description": "Connected-app actions.",
                "enabled": True, "source": "hub",
            },
            {
                # Null description stays null; a disabled skill keeps its row.
                "key": "kanban", "name": "kanban", "description": None,
                "enabled": False, "source": "builtin",
            },
            {
                # An empty description reads as "none", not an empty string.
                "key": "meeting-notes", "name": "meeting-notes",
                "description": None, "enabled": True, "source": "local",
            },
        ])

    def test_no_rows_is_an_empty_inventory_not_an_error(self) -> None:
        # Company runtimes have no mirror rows: an empty list, same contract
        # as an unsynced board.
        payload, _ = self._skills([])
        self.assertEqual(payload, {"skills": []})

    def test_malformed_rows_are_dropped_not_crashed_on(self) -> None:
        payload, _ = self._skills([
            "not a row",
            {"description": "no name"},
            {"name": "   ", "source": "hub"},
            {"name": "no-source"},
            {"name": "blank-source", "source": ""},
            {"name": "ok", "source": "local", "enabled": "yes", "description": 42},
        ])
        self.assertEqual(payload["skills"], [{
            # Non-bool enabled defaults to True, non-string description to None.
            "key": "ok", "name": "ok", "description": None,
            "enabled": True, "source": "local",
        }])

    def test_a_failed_read_is_502(self) -> None:
        supabase = mock.Mock()
        supabase.rest.side_effect = WORKER.HttpFailure(500)
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase).skills({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 502)
        self.assertEqual(caught.exception.message, "skills unreadable")

    def test_a_non_list_response_is_502(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"error": "surprise"}
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase).skills({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 502)


class HandlerRoutingTests(unittest.TestCase):
    def _handler(self, token: str, path: str):
        handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
        handler.headers = {"Authorization": f"Bearer {token}"}
        handler.path = path
        out: dict = {}
        handler._json = lambda status, payload: out.update(status=status, payload=payload)
        return handler, out

    def test_get_routes_to_skills(self) -> None:
        bridge = _bridge(mock.Mock())
        WORKER.KanbanBridgeHandler.bridge = bridge
        handler, out = self._handler("secret", f"/v1/skills?runtime_id={RUNTIME_ID}")
        with mock.patch.object(bridge, "skills", return_value={"skills": []}) as skills:
            handler.do_GET()
        self.assertEqual(out["status"], 200)
        self.assertEqual(skills.call_args.args[0]["runtime_id"], [RUNTIME_ID])

    def test_bridge_errors_reach_the_client_as_json(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()  # no supabase -> 503
        handler, out = self._handler("secret", f"/v1/skills?runtime_id={RUNTIME_ID}")
        handler.do_GET()
        self.assertEqual(out["status"], 503)
        self.assertEqual(out["payload"], {"error": "skills not configured"})

    def test_wrong_token_is_401(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge(mock.Mock())
        handler, out = self._handler("wrong", f"/v1/skills?runtime_id={RUNTIME_ID}")
        handler.do_GET()
        self.assertEqual(out["status"], 401)


if __name__ == "__main__":
    unittest.main()
