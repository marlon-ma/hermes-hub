"""/v1/notifications on the kanban bridge: the office inbox reads the hub bell.

GET /v1/notifications?org&user&limit relays the bridge-gated
list_office_notifications RPC (the same personal_notifications rows and
unread count the hub bell serves); POST {org, user, action: "mark_all_read"}
relays mark_office_notifications_read. These tests pin the RPC payloads, the
camelCase row mapping, the parameter validation, and the handler routing.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location(
    "hermes_runtime_worker_notifications_bridge", WORKER_PATH
)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

ORG_ID = "0a67c9be-5c1a-4b19-8d68-6f9ce2c4a90d"
USER_ID = "9f3f0f6a-19a1-4d10-9a44-7f5f4f2b3c1e"

NOTIFICATION_ROW = {
    "id": "3f56b6c6-1111-4222-8333-444455556666",
    "event_kind": "task_blocked_needs_input",
    "title": "Deploy is blocked",
    "body": "Needs a credential.",
    "hub_link": "/tasks",
    "status": "sent",
    "error_code": None,
    "read_at": None,
    "created_at": "2026-08-25T10:00:00+00:00",
}


def _bridge(supabase=None):
    runtime = mock.Mock()
    runtime.targets = {}
    return WORKER.KanbanBridge(
        WORKER._RuntimeRef(runtime), "secret", WORKER.KanbanSync(),
        supabase=supabase, routines=None,
    )


class NotificationsValidationTests(unittest.TestCase):
    def test_bad_org_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).notifications({"org": ["nope"], "user": [USER_ID]})
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "invalid org")

    def test_missing_user_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).notifications({"org": [ORG_ID]})
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "invalid user")

    def test_invalid_limit_is_400(self) -> None:
        for limit in ("zero", "0", "-3", "31"):
            with self.assertRaises(WORKER.BridgeError) as caught:
                _bridge(mock.Mock()).notifications(
                    {"org": [ORG_ID], "user": [USER_ID], "limit": [limit]}
                )
            self.assertEqual(caught.exception.status, 400, limit)
            self.assertEqual(caught.exception.message, "invalid limit", limit)

    def test_missing_supabase_is_503(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().notifications({"org": [ORG_ID], "user": [USER_ID]})
        self.assertEqual(caught.exception.status, 503)
        self.assertEqual(caught.exception.message, "notifications not configured")


class NotificationsReadTests(unittest.TestCase):
    def _list(self, result, query_extra=None):
        supabase = mock.Mock()
        supabase.rest.return_value = result
        payload = _bridge(supabase).notifications(
            {"org": [ORG_ID], "user": [USER_ID], **(query_extra or {})}
        )
        return payload, supabase.rest

    def test_rpc_carries_the_tenant_identity_and_limit(self) -> None:
        _, rest = self._list(
            {"notifications": [], "unread": 0}, query_extra={"limit": ["5"]}
        )
        self.assertEqual(rest.call_args.args, ("rpc/list_office_notifications",))
        self.assertEqual(rest.call_args.kwargs["method"], "POST")
        self.assertEqual(rest.call_args.kwargs["payload"], {
            "target_organization_id": ORG_ID,
            "target_user_id": USER_ID,
            "target_limit": 5,
        })

    def test_default_limit_is_30(self) -> None:
        _, rest = self._list({"notifications": [], "unread": 0})
        self.assertEqual(rest.call_args.kwargs["payload"]["target_limit"], 30)

    def test_rows_map_to_camel_case(self) -> None:
        payload, _ = self._list({"notifications": [NOTIFICATION_ROW], "unread": 1})
        self.assertEqual(payload["unread"], 1)
        self.assertEqual(payload["notifications"], [{
            "id": NOTIFICATION_ROW["id"],
            "eventKind": "task_blocked_needs_input",
            "title": "Deploy is blocked",
            "body": "Needs a credential.",
            "hubLink": "/tasks",
            "status": "sent",
            "errorCode": None,
            "readAt": None,
            "createdAt": "2026-08-25T10:00:00+00:00",
        }])

    def test_malformed_rows_are_dropped_not_crashed_on(self) -> None:
        payload, _ = self._list({
            "notifications": ["not a row", {"no": "id"}, NOTIFICATION_ROW],
            "unread": "many",
        })
        self.assertEqual(len(payload["notifications"]), 1)
        self.assertEqual(payload["unread"], 0, "non-integer unread coerces to 0")

    def test_a_failed_read_is_502(self) -> None:
        supabase = mock.Mock()
        supabase.rest.side_effect = WORKER.HttpFailure(500)
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase).notifications({"org": [ORG_ID], "user": [USER_ID]})
        self.assertEqual(caught.exception.status, 502)
        self.assertEqual(caught.exception.message, "notifications unreadable")

    def test_a_shapeless_response_is_502(self) -> None:
        for result in (["rows"], {"unread": 3}, None):
            supabase = mock.Mock()
            supabase.rest.return_value = result
            with self.assertRaises(WORKER.BridgeError) as caught:
                _bridge(supabase).notifications({"org": [ORG_ID], "user": [USER_ID]})
            self.assertEqual(caught.exception.status, 502, result)


class NotificationsMarkReadTests(unittest.TestCase):
    def test_mark_all_read_relays_the_rpc(self) -> None:
        supabase = mock.Mock()
        supabase.rest.return_value = {"marked": 4}
        payload = _bridge(supabase).mark_notifications_read(
            {"org": ORG_ID, "user": USER_ID, "action": "mark_all_read"}
        )
        self.assertEqual(payload, {"ok": True, "marked": 4})
        self.assertEqual(
            supabase.rest.call_args.args, ("rpc/mark_office_notifications_read",)
        )
        self.assertEqual(supabase.rest.call_args.kwargs["payload"], {
            "target_organization_id": ORG_ID,
            "target_user_id": USER_ID,
        })

    def test_unknown_action_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(mock.Mock()).mark_notifications_read(
                {"org": ORG_ID, "user": USER_ID, "action": "mark_one_read"}
            )
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "invalid action")

    def test_bad_identity_is_400(self) -> None:
        for body in ({"user": USER_ID}, {"org": ORG_ID, "user": 7}, "text"):
            with self.assertRaises(WORKER.BridgeError) as caught:
                _bridge(mock.Mock()).mark_notifications_read(body)
            self.assertEqual(caught.exception.status, 400, body)

    def test_missing_supabase_is_503(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mark_notifications_read(
                {"org": ORG_ID, "user": USER_ID, "action": "mark_all_read"}
            )
        self.assertEqual(caught.exception.status, 503)

    def test_a_failed_write_is_502(self) -> None:
        supabase = mock.Mock()
        supabase.rest.side_effect = WORKER.HttpFailure(500)
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(supabase).mark_notifications_read(
                {"org": ORG_ID, "user": USER_ID, "action": "mark_all_read"}
            )
        self.assertEqual(caught.exception.status, 502)
        self.assertEqual(caught.exception.message, "notifications update failed")


class HandlerRoutingTests(unittest.TestCase):
    def _handler(self, token: str, path: str, body: bytes | None = None):
        handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
        headers = {"Authorization": f"Bearer {token}"}
        if body is not None:
            headers["Content-Length"] = str(len(body))
            handler.rfile = mock.Mock()
            handler.rfile.read.return_value = body
        handler.headers = headers
        handler.path = path
        out: dict = {}
        handler._json = lambda status, payload: out.update(status=status, payload=payload)
        return handler, out

    def test_get_routes_to_notifications(self) -> None:
        bridge = _bridge(mock.Mock())
        WORKER.KanbanBridgeHandler.bridge = bridge
        handler, out = self._handler(
            "secret", f"/v1/notifications?org={ORG_ID}&user={USER_ID}&limit=10"
        )
        with mock.patch.object(
            bridge, "notifications", return_value={"notifications": [], "unread": 0}
        ) as listed:
            handler.do_GET()
        self.assertEqual(out["status"], 200)
        query = listed.call_args.args[0]
        self.assertEqual(query["org"], [ORG_ID])
        self.assertEqual(query["user"], [USER_ID])
        self.assertEqual(query["limit"], ["10"])

    def test_post_routes_to_mark_all_read(self) -> None:
        bridge = _bridge(mock.Mock())
        WORKER.KanbanBridgeHandler.bridge = bridge
        body = (
            '{"org": "%s", "user": "%s", "action": "mark_all_read"}'
            % (ORG_ID, USER_ID)
        ).encode()
        handler, out = self._handler("secret", "/v1/notifications", body=body)
        with mock.patch.object(
            bridge, "mark_notifications_read", return_value={"ok": True, "marked": 2}
        ) as marked:
            handler.do_POST()
        self.assertEqual(out["status"], 200)
        self.assertEqual(out["payload"], {"ok": True, "marked": 2})
        self.assertEqual(marked.call_args.args[0]["action"], "mark_all_read")

    def test_bridge_errors_reach_the_client_as_json(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge()  # no supabase -> 503
        handler, out = self._handler(
            "secret", f"/v1/notifications?org={ORG_ID}&user={USER_ID}"
        )
        handler.do_GET()
        self.assertEqual(out["status"], 503)
        self.assertEqual(out["payload"], {"error": "notifications not configured"})

    def test_wrong_token_is_401(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge(mock.Mock())
        handler, out = self._handler(
            "wrong", f"/v1/notifications?org={ORG_ID}&user={USER_ID}"
        )
        handler.do_GET()
        self.assertEqual(out["status"], 401)


if __name__ == "__main__":
    unittest.main()
