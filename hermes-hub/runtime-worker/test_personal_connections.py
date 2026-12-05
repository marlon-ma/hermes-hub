"""Worker-side personal plumbing that outlived the Google/MCP connectors.

The connectors themselves are gone — apps are connected through Composio, which
needs no container exec (see test_personal_composio_broker.py). What is left
here is the plumbing those connectors happened to share: runtime target
validation, personal provisioning, and Slack delivery.
"""

from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)


class PersonalConnectionWorkerTests(unittest.TestCase):
    def test_target_rejects_unsafe_container_reference(self) -> None:
        with self.assertRaises(RuntimeError):
            WORKER.RuntimeTarget(
                "11111111-1111-4111-8111-111111111111",
                {
                    "api_key": "test-key",
                    "base_url": "http://127.0.0.1:9001",
                    "container_ref": "runtime; touch /tmp/pwned",
                    "profile": "default",
                },
            )

    def test_run_connection_rejects_an_unknown_provider(self) -> None:
        runtime = object.__new__(WORKER.HermesRuntime)
        with self.assertRaises(WORKER.ConnectionFailure) as raised:
            runtime.run_connection({"provider": "google_workspace", "operation": "status"})
        self.assertEqual(raised.exception.code, "unsupported_connection_provider")

    @mock.patch.object(WORKER.subprocess, "run")
    def test_personal_provisioner_never_requests_company_container(self, run) -> None:
        run.return_value = mock.Mock(
            returncode=0,
            stdout='{"container_ref":"personal-1","volume_ref":"/home/hermes/runtimes/data/u-test-personal"}\n',
        )
        provisioner = WORKER.PersonalProvisioner()
        result = provisioner.run(
            {
                "runtime_id": "11111111-1111-4111-8111-111111111111",
                "user_id": "22222222-2222-4222-8222-222222222222",
            },
            {"display_name": "My Saad", "purpose": "Research", "start_mode": "hawala"},
        )
        command = run.call_args.args[0]
        self.assertIn("--personal-only", command)
        self.assertNotIn("--company-runtime-id", command)
        self.assertEqual(result["container_ref"], "personal-1")

    def test_missing_connection_table_does_not_stop_runtime_worker(self) -> None:
        bridge = object.__new__(WORKER.SupabaseBridge)
        bridge.user_id = "33333333-3333-4333-8333-333333333333"
        bridge.runtime_ids = ("11111111-1111-4111-8111-111111111111",)
        bridge.rest = mock.Mock(side_effect=WORKER.HttpFailure(404))
        self.assertIsNone(bridge.claim_connection())

    @mock.patch.dict(WORKER.os.environ, {}, clear=True)
    def test_slack_delivery_without_gateway_token_fails_closed(self) -> None:
        bridge = mock.Mock()
        bridge.slack_delivery.return_value = {
            "id": "delivery-1",
            "slack_channel_id": "D123",
            "slack_team_id": "T123",
            "slack_thread_ts": None,
        }
        WORKER.deliver_personal_slack(bridge, {"id": "job-1"}, "Private answer")
        bridge.finish_slack_delivery.assert_called_once_with(
            "delivery-1", error_code="slack_not_configured"
        )

    @mock.patch.object(WORKER, "json_request", return_value={"ok": True})
    @mock.patch.dict(
        WORKER.os.environ,
        {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-private", "MY_SAAD_SLACK_TEAM_ID": "T123"},
        clear=True,
    )
    def test_slack_delivery_posts_only_to_recorded_dm(self, request) -> None:
        bridge = mock.Mock()
        bridge.slack_delivery.return_value = {
            "id": "delivery-1",
            "slack_channel_id": "D123",
            "slack_team_id": "T123",
            "slack_thread_ts": "123.456",
        }
        WORKER.deliver_personal_slack(bridge, {"id": "job-1"}, "Private answer")
        kwargs = request.call_args.kwargs
        self.assertEqual(kwargs["payload"]["channel"], "D123")
        self.assertEqual(kwargs["payload"]["thread_ts"], "123.456")
        self.assertEqual(kwargs["payload"]["text"], "Private answer")
        bridge.finish_slack_delivery.assert_called_once_with("delivery-1")


if __name__ == "__main__":
    unittest.main()
