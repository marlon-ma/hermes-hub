"""/v1/routines on the kanban bridge: office playbooks over the real scheduler.

GET serves a live read of the container's cron store (the same jobs.json
RoutinesSync mirrors into runtime_agent_routines); POST maps op:"patch"
{enabled} onto `hermes cron pause|resume` and answers 501 for add/remove/run,
which have no runtime path in the pinned image. These tests pin the op
honesty, the exact argv, the camelCase shapes, and the handler routing.
"""
from __future__ import annotations

import importlib.util
import io
import json
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_routines_bridge", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "5ca1ab1e-0000-4000-8000-000000000658"

JOBS_STORE = json.dumps({
    "jobs": [
        {
            "id": "daily-digest", "name": "Daily digest", "schedule": "0 9 * * *",
            "enabled": True, "deliver": "slack", "next_run": "2026-08-26T09:00:00+00:00",
            "last_run": "2026-08-25T09:00:00+00:00", "last_status": "ok",
        },
        {"id": "hourly-check", "interval": "1h", "enabled": False},
    ],
})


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


def _bridge(routines=None, supabase=None):
    return WORKER.KanbanBridge(
        _ref(), "secret", WORKER.KanbanSync(), supabase=supabase, routines=routines,
    )


def _routines(supabase=None):
    return WORKER.RoutinesSync(supabase if supabase is not None else mock.Mock())


def _completed(returncode: int = 0, stdout: str = "", stderr: str = ""):
    return mock.Mock(returncode=returncode, stdout=stdout, stderr=stderr)


class ListRoutinesTests(unittest.TestCase):
    def test_missing_routines_sync_is_503(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().list_routines({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 503)

    def test_bad_runtime_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(_routines()).list_routines({"runtime_id": ["nope"]})
        self.assertEqual(caught.exception.status, 400)

    def test_unknown_runtime_is_404(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(_routines()).list_routines(
                {"runtime_id": ["11111111-1111-4111-8111-111111111111"]}
            )
        self.assertEqual(caught.exception.status, 404)

    def test_list_reads_the_store_and_maps_camel_case(self) -> None:
        bridge = _bridge(_routines())
        with mock.patch.object(
            WORKER.subprocess, "run", return_value=_completed(stdout=JOBS_STORE)
        ) as run:
            payload = bridge.list_routines({"runtime_id": [RUNTIME_ID]})
        argv = run.call_args.args[0]
        # The live read is the same store the guardian mirror uses.
        self.assertEqual(argv[-1], "/opt/data")
        self.assertIn("pin_directory", argv[-2])
        self.assertEqual(len(payload["routines"]), 2)
        digest, hourly = payload["routines"]
        self.assertEqual(digest["id"], "daily-digest")
        self.assertEqual(digest["name"], "Daily digest")
        self.assertEqual(digest["scheduleKind"], "cron")
        self.assertEqual(digest["scheduleDisplay"], "0 9 * * *")
        self.assertEqual(digest["enabled"], True)
        self.assertEqual(digest["deliveryTarget"], "slack")
        self.assertEqual(digest["nextRunAt"], "2026-08-26T09:00:00+00:00")
        self.assertEqual(digest["lastRunOk"], True)
        self.assertEqual(hourly["scheduleKind"], "interval")
        self.assertEqual(hourly["scheduleDisplay"], "1h")
        self.assertEqual(hourly["enabled"], False)

    def test_list_advertises_which_ops_are_real(self) -> None:
        bridge = _bridge(_routines())
        with mock.patch.object(
            WORKER.subprocess, "run", return_value=_completed(stdout=JOBS_STORE)
        ):
            payload = bridge.list_routines({"runtime_id": [RUNTIME_ID]})
        # v0.21's CLI has create/edit/run/remove, so every op is real now; the
        # descriptor is what the hub and the office key their buttons off.
        self.assertEqual(
            payload["ops"],
            {"add": True, "remove": True, "patch": ["enabled", "name", "schedule", "prompt"], "run": True},
        )

    def test_an_unreadable_store_is_502(self) -> None:
        bridge = _bridge(_routines())
        with mock.patch.object(
            WORKER.subprocess, "run",
            return_value=_completed(returncode=1, stderr="exec failed\n"),
        ):
            with self.assertRaises(WORKER.BridgeError) as caught:
                bridge.list_routines({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(caught.exception.status, 502)

    def test_a_missing_store_is_an_empty_list_not_an_error(self) -> None:
        bridge = _bridge(_routines())
        with mock.patch.object(
            WORKER.subprocess, "run",
            return_value=_completed(returncode=1, stderr="No such file or directory\n"),
        ):
            payload = bridge.list_routines({"runtime_id": [RUNTIME_ID]})
        self.assertEqual(payload["routines"], [])

    def test_invalid_store_is_unavailable_instead_of_an_empty_catalog(self) -> None:
        for contents in ('{"jobs":', '{"jobs": {}}', 'null', '{"jobs": [{"id": "bad id"}]}'):
            with self.subTest(contents=contents), mock.patch.object(
                WORKER.subprocess, "run", return_value=_completed(stdout=contents)
            ):
                with self.assertRaises(WORKER.BridgeError) as caught:
                    _bridge(_routines()).list_routines({"runtime_id": [RUNTIME_ID]})
                self.assertEqual(caught.exception.status, 502)

    def test_valid_empty_store_remains_available(self) -> None:
        for contents in ('', '[]', '{"jobs": []}'):
            with self.subTest(contents=contents), mock.patch.object(
                WORKER.subprocess, "run", return_value=_completed(stdout=contents)
            ):
                payload = _bridge(_routines()).list_routines({"runtime_id": [RUNTIME_ID]})
                self.assertEqual(payload["routines"], [])


class MutateRoutineValidationTests(unittest.TestCase):
    def test_non_dict_payload_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(_routines()).mutate_routine(["not", "a", "dict"])
        self.assertEqual(caught.exception.status, 400)

    def test_unknown_op_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(_routines()).mutate_routine({"runtime_id": RUNTIME_ID, "op": "explode"})
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "unknown op")

    def test_missing_routines_sync_is_503(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge().mutate_routine({"runtime_id": RUNTIME_ID, "op": "patch"})
        self.assertEqual(caught.exception.status, 503)

    def test_add_without_a_schedule_and_bad_ids_are_400_before_any_cli_call(self) -> None:
        with mock.patch.object(WORKER.subprocess, "run") as run:
            with self.assertRaises(WORKER.BridgeError) as caught:
                _bridge(_routines()).mutate_routine({"runtime_id": RUNTIME_ID, "op": "add", "name": "x"})
            self.assertEqual(caught.exception.status, 400)
            self.assertEqual(caught.exception.message, "missing schedule")
            for op in ("remove", "run"):
                with self.assertRaises(WORKER.BridgeError) as caught:
                    _bridge(_routines()).mutate_routine({
                        "runtime_id": RUNTIME_ID, "op": op, "routine_id": "not a routine!",
                    })
                self.assertEqual(caught.exception.status, 400, op)
        run.assert_not_called()

    def test_patch_with_a_bad_routine_id_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(_routines()).mutate_routine({
                "runtime_id": RUNTIME_ID, "op": "patch",
                "routine_id": "not a routine!", "enabled": True,
            })
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "invalid routine id")

    def test_patch_of_an_unsupported_field_is_501(self) -> None:
        # name/schedule/prompt ride `cron edit` now; delivery has no edit path.
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(_routines()).mutate_routine({
                "runtime_id": RUNTIME_ID, "op": "patch",
                "routine_id": "daily-digest", "enabled": True, "deliver": "telegram",
            })
        self.assertEqual(caught.exception.status, 501)
        self.assertIn("unsupported patch field: deliver", caught.exception.message)

    def test_patch_without_enabled_is_400(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            _bridge(_routines()).mutate_routine({
                "runtime_id": RUNTIME_ID, "op": "patch", "routine_id": "daily-digest",
            })
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(caught.exception.message, "missing enabled")


class PatchRoutineTests(unittest.TestCase):
    def _patch(self, run_side_effect, enabled: bool, supabase=None):
        routines = _routines(supabase)
        bridge = _bridge(routines)
        with mock.patch.object(WORKER.subprocess, "run", side_effect=run_side_effect) as run:
            payload = bridge.mutate_routine({
                "runtime_id": RUNTIME_ID, "op": "patch",
                "routine_id": "daily-digest", "enabled": enabled,
            })
        return payload, [call.args[0] for call in run.call_args_list], routines

    def test_patch_of_an_unknown_routine_is_404(self) -> None:
        with mock.patch.object(
            WORKER.subprocess, "run", return_value=_completed(stdout=JOBS_STORE)
        ):
            with self.assertRaises(WORKER.BridgeError) as caught:
                _bridge(_routines()).mutate_routine({
                    "runtime_id": RUNTIME_ID, "op": "patch",
                    "routine_id": "no-such", "enabled": True,
                })
        self.assertEqual(caught.exception.status, 404)

    def test_disable_runs_cron_pause_and_returns_the_fresh_row(self) -> None:
        store = json.loads(JOBS_STORE)
        store["jobs"][0]["enabled"] = False
        paused_store = json.dumps(store)
        supabase = mock.Mock()
        payload, calls, routines = self._patch(
            [
                _completed(stdout=JOBS_STORE),   # pre-read: confirm it exists
                _completed(),                    # hermes cron pause
                _completed(stdout=paused_store), # post-read: scheduler's truth
            ],
            enabled=False,
            supabase=supabase,
        )
        self.assertEqual(calls[1][-3:], ["cron", "pause", "daily-digest"])
        self.assertIn("hermes", calls[1])
        self.assertEqual(payload["ok"], True)
        self.assertEqual(payload["routine"]["id"], "daily-digest")
        self.assertEqual(payload["routine"]["enabled"], False)
        # The Supabase mirror is refreshed best-effort with the new snapshot.
        self.assertEqual(supabase.sync_agent_routines.call_count, 1)
        synced_id, synced_rows, synced_profile = supabase.sync_agent_routines.call_args.args
        self.assertEqual(synced_profile, "default")
        self.assertEqual(synced_id, RUNTIME_ID)
        self.assertEqual(synced_rows[0]["enabled"], False)
        self.assertEqual(routines.names[RUNTIME_ID]["daily-digest"], "Daily digest")

    def test_enable_runs_cron_resume(self) -> None:
        store = json.loads(JOBS_STORE)
        store["jobs"][1]["enabled"] = True
        resumed_store = json.dumps(store)
        routines = _routines()
        bridge = _bridge(routines)
        with mock.patch.object(
            WORKER.subprocess, "run",
            side_effect=[
                _completed(stdout=JOBS_STORE),
                _completed(),
                _completed(stdout=resumed_store),
            ],
        ) as run:
            payload = bridge.mutate_routine({
                "runtime_id": RUNTIME_ID, "op": "patch",
                "routine_id": "hourly-check", "enabled": True,
            })
        self.assertEqual(run.call_args_list[1].args[0][-3:], ["cron", "resume", "hourly-check"])
        self.assertEqual(payload["routine"]["enabled"], True)

    def test_patch_to_the_current_state_skips_the_cli(self) -> None:
        payload, calls, _ = self._patch([_completed(stdout=JOBS_STORE)], enabled=True)
        self.assertEqual(len(calls), 1, "no pause/resume for a no-op patch")
        self.assertEqual(payload["routine"]["enabled"], True)

    def test_a_failed_cli_call_is_502_with_the_stderr_tail(self) -> None:
        with self.assertRaises(WORKER.BridgeError) as caught:
            self._patch(
                [
                    _completed(stdout=JOBS_STORE),
                    _completed(returncode=1, stderr="no such job\n"),
                ],
                enabled=False,
            )
        self.assertEqual(caught.exception.status, 502)
        self.assertIn("no such job", caught.exception.message)

    def test_a_failed_mirror_sync_never_fails_the_patch(self) -> None:
        store = json.loads(JOBS_STORE)
        store["jobs"][0]["enabled"] = False
        supabase = mock.Mock()
        supabase.sync_agent_routines.side_effect = RuntimeError("supabase down")
        payload, _, _ = self._patch(
            [
                _completed(stdout=JOBS_STORE),
                _completed(),
                _completed(stdout=json.dumps(store)),
            ],
            enabled=False,
            supabase=supabase,
        )
        self.assertEqual(payload["ok"], True)


class HandlerRoutingTests(unittest.TestCase):
    def _handler(self, token: str, path: str, body: bytes | None = None):
        handler = WORKER.KanbanBridgeHandler.__new__(WORKER.KanbanBridgeHandler)
        headers = {"Authorization": f"Bearer {token}"}
        if body is not None:
            headers["Content-Length"] = str(len(body))
            handler.rfile = io.BytesIO(body)
        handler.headers = headers
        handler.path = path
        out: dict = {}
        handler._json = lambda status, payload: out.update(status=status, payload=payload)
        return handler, out

    def test_get_routes_to_list_routines(self) -> None:
        bridge = _bridge(_routines())
        WORKER.KanbanBridgeHandler.bridge = bridge
        handler, out = self._handler("secret", f"/v1/routines?runtime_id={RUNTIME_ID}")
        with mock.patch.object(
            bridge, "list_routines", return_value={"routines": [], "ops": {}}
        ) as listed:
            handler.do_GET()
        self.assertEqual(out["status"], 200)
        self.assertEqual(listed.call_args.args[0]["runtime_id"], [RUNTIME_ID])

    def test_post_routes_to_mutate_routine(self) -> None:
        bridge = _bridge(_routines())
        WORKER.KanbanBridgeHandler.bridge = bridge
        body = json.dumps({
            "runtime_id": RUNTIME_ID, "op": "patch",
            "routine_id": "daily-digest", "enabled": False,
        }).encode()
        handler, out = self._handler("secret", "/v1/routines", body=body)
        with mock.patch.object(
            bridge, "mutate_routine", return_value={"ok": True}
        ) as mutate:
            handler.do_POST()
        self.assertEqual(out["status"], 200)
        self.assertEqual(mutate.call_args.args[0]["op"], "patch")

    def test_post_501_reaches_the_client_as_json(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge(_routines())
        body = json.dumps({
            "runtime_id": RUNTIME_ID, "op": "patch", "routine_id": "daily-digest",
            "enabled": True, "deliver": "telegram",
        }).encode()
        handler, out = self._handler("secret", "/v1/routines", body=body)
        handler.do_POST()
        self.assertEqual(out["status"], 501)
        self.assertIn("unsupported patch field", out["payload"]["error"])

    def test_wrong_token_is_401(self) -> None:
        WORKER.KanbanBridgeHandler.bridge = _bridge(_routines())
        handler, out = self._handler("wrong", f"/v1/routines?runtime_id={RUNTIME_ID}")
        handler.do_GET()
        self.assertEqual(out["status"], 401)


if __name__ == "__main__":
    unittest.main()
