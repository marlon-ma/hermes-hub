from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_lease_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

WORKER_USER_ID = "33333333-3333-4333-8333-333333333333"
RUNTIME_ID = "11111111-1111-4111-8111-111111111111"


def _job() -> dict[str, object]:
    return {
        "conversation_id": "conv-1",
        "id": "44444444-4444-4444-8444-444444444444",
        "input_content": None,
        "message": "hello",
        "organization_id": "55555555-5555-4555-8555-555555555555",
        "runtime_id": RUNTIME_ID,
        "runtime_profile": "default",
        "session_id": "hub_personal_abc_conv-1",
        "user_id": "66666666-6666-4666-8666-666666666666",
        "workspace_mode": "personal",
    }


class RuntimeJobLeaseTests(unittest.TestCase):
    """A worker restart mid-run used to strand a chat job in 'running' forever."""

    def bridge(self) -> object:
        bridge = object.__new__(WORKER.SupabaseBridge)
        bridge.user_id = WORKER_USER_ID
        bridge.runtime_ids = (RUNTIME_ID,)
        return bridge

    def test_reap_fails_expired_leases(self) -> None:
        bridge = self.bridge()
        bridge.rest = mock.Mock(return_value=[])

        self.assertEqual(bridge.reap_expired_jobs(), [])

        reap = bridge.rest.call_args_list[0]
        self.assertEqual(reap.args[0], "runtime_jobs")
        self.assertEqual(reap.kwargs["method"], "PATCH")

        query = dict(reap.kwargs["query"])
        self.assertEqual(query["status"], "eq.running")
        self.assertTrue(query["lease_expires_at"].startswith("lt."))

        payload = reap.kwargs["payload"]
        self.assertEqual(payload["status"], "failed")
        self.assertEqual(payload["error"], "worker_timeout")
        self.assertIsNone(payload["lease_expires_at"])
        # The ephemeral multimodal blob can be ~6 MB; a dead row must not keep it.
        self.assertIsNone(payload["input_content"])

    def test_reap_only_touches_this_workers_own_leases(self) -> None:
        # The update policy's WITH CHECK requires claimed_by = auth.uid(), so a
        # reap that forgot this filter would fail the whole poll loop.
        bridge = self.bridge()
        bridge.rest = mock.Mock(return_value=[])

        bridge.reap_expired_jobs()

        query = dict(bridge.rest.call_args_list[0].kwargs["query"])
        self.assertEqual(query["claimed_by"], f"eq.{WORKER_USER_ID}")

    def test_reap_returns_the_rows_so_the_requester_can_be_told(self) -> None:
        # Failing the row without answering the person leaves a Slack DM looking
        # exactly like being ignored, which is the whole bug.
        bridge = self.bridge()
        bridge.rest = mock.Mock(return_value=[_job()])

        self.assertEqual(bridge.reap_expired_jobs(), [_job()])
        self.assertEqual(bridge.rest.call_args.kwargs["prefer"], "return=representation")

    def test_reap_survives_a_response_that_is_not_a_list(self) -> None:
        bridge = self.bridge()
        bridge.rest = mock.Mock(return_value=None)

        self.assertEqual(bridge.reap_expired_jobs(), [])

    def test_claim_takes_the_oldest_queued_job(self) -> None:
        bridge = self.bridge()
        claimed_row = dict(_job(), status="running")
        bridge.rest = mock.Mock(side_effect=[[_job()], [claimed_row]])

        claimed = bridge.claim()

        self.assertIsNotNone(claimed)
        self.assertEqual(claimed["id"], _job()["id"])
        self.assertEqual(bridge.rest.call_count, 2)
        self.assertEqual(bridge.rest.call_args_list[0].kwargs["query"][1], ("status", "eq.queued"))


class StrandedJobNoticeTests(unittest.TestCase):
    """The repair is only real once the person waiting hears about it."""

    def test_each_stranded_job_gets_a_slack_notice(self) -> None:
        bridge = mock.Mock()
        bridge.reap_expired_jobs.return_value = [_job()]

        with mock.patch.object(WORKER, "deliver_personal_slack") as deliver:
            WORKER.notify_stranded_jobs(bridge)

        deliver.assert_called_once()
        self.assertEqual(deliver.call_args.args[1], _job())
        self.assertIn("send it again", deliver.call_args.args[2])

    def test_nothing_is_sent_when_nothing_was_stranded(self) -> None:
        bridge = mock.Mock()
        bridge.reap_expired_jobs.return_value = []

        with mock.patch.object(WORKER, "deliver_personal_slack") as deliver:
            WORKER.notify_stranded_jobs(bridge)

        deliver.assert_not_called()

    def test_a_failing_reap_does_not_stop_the_poll_loop(self) -> None:
        # This runs on the hot path before every claim; it must never be the
        # reason the worker stops answering.
        bridge = mock.Mock()
        bridge.reap_expired_jobs.side_effect = RuntimeError("supabase is down")

        WORKER.notify_stranded_jobs(bridge)

    def test_a_failing_notice_does_not_stop_the_others(self) -> None:
        bridge = mock.Mock()
        second = dict(_job(), id="77777777-7777-4777-8777-777777777777")
        bridge.reap_expired_jobs.return_value = [_job(), second]

        with mock.patch.object(WORKER, "deliver_personal_slack") as deliver:
            deliver.side_effect = [RuntimeError("slack is down"), None]
            WORKER.notify_stranded_jobs(bridge)

        self.assertEqual(deliver.call_count, 2)


if __name__ == "__main__":
    unittest.main()
