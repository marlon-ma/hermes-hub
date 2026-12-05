from __future__ import annotations

import importlib.util
import os
import pathlib
import socket
import tempfile
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_routines_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

RUNTIME_A = "11111111-1111-4111-8111-111111111111"
RUNTIME_B = "22222222-2222-4222-8222-222222222222"


def make_target(runtime_id: str, container_ref: str | None) -> object:
    return WORKER.RuntimeTarget(
        runtime_id,
        {
            "api_key": "test-key",
            "base_url": "http://127.0.0.1:9001",
            "container_ref": container_ref,
            "profile": "default",
        },
    )


def make_runtime(targets: dict[str, object]) -> object:
    runtime = WORKER.HermesRuntime.__new__(WORKER.HermesRuntime)
    runtime.targets = targets
    return runtime


class NormalizeTests(unittest.TestCase):
    def test_normalizes_a_cron_routine(self):
        routine = WORKER.RoutinesSync.normalize(
            {
                "id": "daily-brief",
                "name": "Daily briefing",
                "schedule": "0 9 * * *",
                "enabled": True,
                "deliver": "slack:U123",
                "next_run_at": "2026-08-07T09:00:00Z",
                "last_run_at": "2026-08-06T09:00:00Z",
                "last_status": "ok",
            }
        )
        self.assertEqual(
            routine,
            {
                "routine_id": "daily-brief",
                "name": "Daily briefing",
                "schedule_kind": "cron",
                "schedule_display": "0 9 * * *",
                "enabled": True,
                "delivery_target": "slack:U123",
                "next_run_at": "2026-08-07T09:00:00Z",
                "last_run_at": "2026-08-06T09:00:00Z",
                "last_run_ok": True,
            },
        )

    def test_infers_interval_kind_and_disabled_and_error(self):
        routine = WORKER.RoutinesSync.normalize(
            {
                "routine_id": "poll-mail",
                "interval": "every 3 days",
                "disabled": True,
                "last_run_ok": False,
            }
        )
        assert routine is not None
        self.assertEqual(routine["schedule_kind"], "interval")
        self.assertEqual(routine["schedule_display"], "every 3 days")
        self.assertFalse(routine["enabled"])
        self.assertFalse(routine["last_run_ok"])
        # No name supplied -> falls back to the routine id.
        self.assertEqual(routine["name"], "poll-mail")

    def test_rejects_rows_without_a_valid_id(self):
        self.assertIsNone(WORKER.RoutinesSync.normalize({"name": "no id"}))
        self.assertIsNone(WORKER.RoutinesSync.normalize({"id": "bad id with spaces"}))
        self.assertIsNone(WORKER.RoutinesSync.normalize("not a dict"))


class ParseTests(unittest.TestCase):
    def test_parses_a_json_array(self):
        rows = WORKER.RoutinesSync.parse_routines('[{"id": "a", "schedule": "* * * * *"}]')
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["routine_id"], "a")

    def test_parses_a_wrapped_object_and_skips_invalid_rows(self):
        rows = WORKER.RoutinesSync.parse_routines(
            '{"routines": [{"id": "a"}, {"name": "no-id-and-spaces are ok as name only"}]}'
        )
        # The second row has no usable id (its name has spaces), so it drops.
        self.assertEqual([row["routine_id"] for row in rows], ["a"])

    def test_tolerates_a_trailing_banner_line(self):
        rows = WORKER.RoutinesSync.parse_routines('[{"id": "a"}]\nDone.\n')
        self.assertEqual([row["routine_id"] for row in rows], ["a"])

    def test_empty_output_is_empty(self):
        self.assertEqual(WORKER.RoutinesSync.parse_routines("  \n"), [])


class SyncAllTests(unittest.TestCase):
    def test_company_targets_are_mirrored_for_shared_routine_metadata(self):
        bridge = mock.Mock()
        bridge.rest.return_value = []
        sync = WORKER.RoutinesSync(bridge)
        target = WORKER.RuntimeTarget(RUNTIME_A, {
            "api_key": "test-key", "base_url": "http://127.0.0.1:9001",
            "container_ref": "saad-company", "profile": "default", "workspace_mode": "company",
        })
        runtime = make_runtime({RUNTIME_A: target})
        with mock.patch.object(sync, "_read_cron", return_value='{"jobs":[{"id":"shared","name":"Company briefing","schedule":"0 9 * * *"}]}'):
            sync.sync_all(runtime)
        bridge.sync_agent_routines.assert_called_once_with(RUNTIME_A, [{
            "routine_id": "shared", "name": "Company briefing", "schedule_kind": "cron",
            "schedule_display": "0 9 * * *", "enabled": True, "profile": "default",
        }])

    def test_one_failing_container_does_not_block_the_others(self):
        bridge = mock.Mock()
        bridge.rest.return_value = []
        sync = WORKER.RoutinesSync(bridge)
        runtime = make_runtime(
            {
                RUNTIME_A: make_target(RUNTIME_A, "saad-a"),
                RUNTIME_B: make_target(RUNTIME_B, "saad-b"),
            }
        )

        def collect(target, *, strict=False):
            if target.runtime_id == RUNTIME_A:
                raise RuntimeError("cron list failed")
            return [{"routine_id": "b1"}]

        with mock.patch.object(sync, "collect", side_effect=collect):
            sync.sync_all(runtime)

        # The healthy runtime still synced; the broken one recorded a failure.
        bridge.sync_agent_routines.assert_called_once_with(RUNTIME_B, [{"routine_id": "b1"}])
        self.assertEqual(sync._failures.get(RUNTIME_A), 1)
        self.assertNotIn(RUNTIME_B, sync._failures)

    def test_targets_without_a_container_are_skipped(self):
        bridge = mock.Mock()
        bridge.rest.return_value = []
        sync = WORKER.RoutinesSync(bridge)
        runtime = make_runtime({RUNTIME_A: make_target(RUNTIME_A, None)})
        with mock.patch.object(sync, "collect") as collect:
            sync.sync_all(runtime)
        collect.assert_not_called()
        bridge.sync_agent_routines.assert_not_called()

    def test_backs_off_after_the_failure_limit_and_resets_on_success(self):
        bridge = mock.Mock()
        bridge.rest.return_value = []
        sync = WORKER.RoutinesSync(bridge)
        runtime = make_runtime({RUNTIME_A: make_target(RUNTIME_A, "saad-a")})

        # Drive it right up to the suspension threshold.
        sync._failures[RUNTIME_A] = sync.failure_limit - 1
        with mock.patch.object(sync, "collect", side_effect=RuntimeError("boom")):
            sync.sync_all(runtime)
        self.assertEqual(sync._failures[RUNTIME_A], sync.failure_limit)
        self.assertIn(RUNTIME_A, sync._suspended_until)

        # While suspended, a sync that could succeed is skipped entirely.
        with mock.patch.object(sync, "collect", return_value=[]) as collect:
            sync.sync_all(runtime)
        collect.assert_not_called()
        bridge.sync_agent_routines.assert_not_called()

        # Once the backoff window elapses, a success clears the counter.
        sync._suspended_until[RUNTIME_A] = 0.0
        with mock.patch.object(sync, "collect", return_value=[]):
            sync.sync_all(runtime)
        bridge.sync_agent_routines.assert_called_once_with(RUNTIME_A, [])
        self.assertNotIn(RUNTIME_A, sync._failures)
        self.assertNotIn(RUNTIME_A, sync._suspended_until)


class SdNotifyTests(unittest.TestCase):
    def test_no_ops_without_a_socket(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            # Must not raise and must not touch the socket module at all.
            with mock.patch.object(WORKER.socket, "socket") as factory:
                WORKER.sd_notify("READY=1")
            factory.assert_not_called()

    def test_emits_a_datagram_when_the_socket_is_set(self):
        directory = tempfile.mkdtemp()
        path = os.path.join(directory, "n")
        server = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        try:
            server.bind(path)
            server.settimeout(2)
            with mock.patch.dict(os.environ, {"NOTIFY_SOCKET": path}):
                WORKER.sd_notify("WATCHDOG=1")
            self.assertEqual(server.recv(64), b"WATCHDOG=1")
        finally:
            server.close()
            os.unlink(path)
            os.rmdir(directory)


class OpsNotifyTests(unittest.TestCase):
    def setUp(self):
        WORKER._ops_notify_last.clear()

    def test_no_ops_without_a_channel(self):
        with mock.patch.dict(os.environ, {"MY_SAAD_SLACK_BOT_TOKEN": "x"}, clear=True):
            with mock.patch.object(WORKER, "json_request") as request:
                WORKER.ops_notify("stream_failed", "runtime=abc")
        request.assert_not_called()

    def test_dedupes_per_code_within_the_interval(self):
        env = {"OPS_SLACK_CHANNEL_ID": "C1", "MY_SAAD_SLACK_BOT_TOKEN": "x"}
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(WORKER, "json_request") as request:
                WORKER.ops_notify("stream_failed", "runtime=abc")
                WORKER.ops_notify("stream_failed", "runtime=abc")
                WORKER.ops_notify("provisioning_failed", "runtime=def")
        # Two distinct codes fire; the repeat of the first is suppressed.
        self.assertEqual(request.call_count, 2)

    def test_a_failing_post_still_dedupes(self):
        env = {"OPS_SLACK_CHANNEL_ID": "C1", "MY_SAAD_SLACK_BOT_TOKEN": "x"}
        with mock.patch.dict(os.environ, env, clear=True):
            with mock.patch.object(WORKER, "json_request", side_effect=RuntimeError("slack down")) as request:
                WORKER.ops_notify("slack_delivery_failed", "runtime=abc")
                WORKER.ops_notify("slack_delivery_failed", "runtime=abc")
        # The first attempt raised (swallowed); the second is still deduped.
        self.assertEqual(request.call_count, 1)


if __name__ == "__main__":
    unittest.main()
