"""Durable Slack delivery: retry transient failures, pass permanent slugs through.

The agent's answer is already computed and the job is 'completed', so a single
failed chat.postMessage loses the reply forever. post_slack_message bounds a few
retries for transient failures (5xx, 429, flaky sockets, transient ok:false) and
stops immediately on a permanent error (a deleted channel, a revoked token),
returning that slug so personal_slack_deliveries becomes diagnosable.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_retry_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

TOKEN = "xoxb-test"
PAYLOAD = {"channel": "D1", "text": "hello"}


def run(side_effect):
    """Drive post_slack_message with a scripted json_request and a no-op sleep.

    Returns (ok, error_code, attempts, sleeps).
    """
    calls = {"attempts": 0, "sleeps": 0}

    def json_request(*_args, **_kwargs):
        calls["attempts"] += 1
        outcome = side_effect(calls["attempts"])
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def sleep(_seconds):
        calls["sleeps"] += 1

    with mock.patch.object(WORKER, "json_request", side_effect=json_request):
        ok, error_code = WORKER.post_slack_message(TOKEN, PAYLOAD, sleep=sleep)
    return ok, error_code, calls["attempts"], calls["sleeps"]


class PostSlackMessageTests(unittest.TestCase):
    def test_first_attempt_success_makes_no_retry(self) -> None:
        ok, error_code, attempts, sleeps = run(lambda n: {"ok": True})
        self.assertTrue(ok)
        self.assertIsNone(error_code)
        self.assertEqual(attempts, 1)
        self.assertEqual(sleeps, 0)

    def test_transient_5xx_then_success(self) -> None:
        ok, _, attempts, sleeps = run(
            lambda n: WORKER.HttpFailure(503) if n == 1 else {"ok": True}
        )
        self.assertTrue(ok)
        self.assertEqual(attempts, 2)
        self.assertEqual(sleeps, 1)

    def test_rate_limit_then_success(self) -> None:
        ok, _, attempts, _ = run(
            lambda n: WORKER.HttpFailure(429) if n == 1 else {"ok": True}
        )
        self.assertTrue(ok)
        self.assertEqual(attempts, 2)

    def test_network_error_then_success(self) -> None:
        ok, _, attempts, _ = run(
            lambda n: TimeoutError("socket") if n == 1 else {"ok": True}
        )
        self.assertTrue(ok)
        self.assertEqual(attempts, 2)

    def test_permanent_error_stops_immediately_with_its_slug(self) -> None:
        ok, error_code, attempts, sleeps = run(lambda n: {"ok": False, "error": "channel_not_found"})
        self.assertFalse(ok)
        self.assertEqual(error_code, "channel_not_found")
        self.assertEqual(attempts, 1)
        self.assertEqual(sleeps, 0)

    def test_client_http_error_is_not_retried(self) -> None:
        ok, error_code, attempts, _ = run(lambda n: WORKER.HttpFailure(400))
        self.assertFalse(ok)
        self.assertEqual(error_code, "slack_http_error")
        self.assertEqual(attempts, 1)

    def test_persistent_transient_error_exhausts_attempts(self) -> None:
        ok, error_code, attempts, sleeps = run(lambda n: {"ok": False, "error": "ratelimited"})
        self.assertFalse(ok)
        self.assertEqual(error_code, "ratelimited")
        self.assertEqual(attempts, WORKER.SLACK_DELIVERY_ATTEMPTS)
        self.assertEqual(sleeps, WORKER.SLACK_DELIVERY_ATTEMPTS - 1)


if __name__ == "__main__":
    unittest.main()
