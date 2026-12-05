from __future__ import annotations

import importlib.util
import pathlib
import subprocess
import unittest
from datetime import timedelta
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_provisioning_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)


def _provisioner_error(last_stderr_line: str) -> RuntimeError:
    """Shaped the way PersonalProvisioner.run reports a non-zero exit."""
    return RuntimeError(f"Personal runtime provisioner failed rc=1: {last_stderr_line}")


class ProvisioningFailureClassificationTests(unittest.TestCase):
    """Every failure used to be stored as the opaque string `provisioning_failed`."""

    def test_real_provisioner_messages_map_to_distinct_codes(self) -> None:
        cases = {
            "RuntimeError: No loopback port is available for a Personal runtime": "port_pool_exhausted",
            "RuntimeError: Loopback port is already in use: 9207": "port_in_use",
            "TimeoutError: Runtime 1111 did not become healthy": "health_timeout",
            "RuntimeError: Runtime 1111 entered state exited": "container_unhealthy",
            "RuntimeError: Hawala company context is not installed on this Runtime host": "company_base_missing",
            "RuntimeError: Hawala Personal compose overlay is missing": "compose_overlay_missing",
            "RuntimeError: Agent builder skill is missing: /opt/skills/agent-builder": "runtime_source_missing",
            "RuntimeError: Google OAuth client must be a Web application credential": "google_oauth_client_invalid",
            "RuntimeError: Existing Personal deployment identity does not match this request": "deployment_identity_conflict",
            "RuntimeError: Expected exactly one container for runtime 1111": "container_missing",
            "RuntimeError: Provisioning API request failed with HTTP 503": "provisioning_api_failed",
            "RuntimeError: Runtime directory permissions are too broad: /home/hermes/runtimes": "runtime_path_unsafe",
        }
        for stderr_line, expected in cases.items():
            with self.subTest(stderr_line=stderr_line):
                code, detail = WORKER.classify_provisioning_failure(_provisioner_error(stderr_line))
                self.assertEqual(code, expected)
                self.assertIn("provisioner failed", detail)

    def test_oauth_missing_file_beats_the_generic_missing_needle(self) -> None:
        # "Google OAuth client file is missing: ..." also contains "is missing:".
        code, _ = WORKER.classify_provisioning_failure(
            _provisioner_error("RuntimeError: Google OAuth client file is missing: /etc/google.json")
        )
        self.assertEqual(code, "google_oauth_client_missing")

    def test_subprocess_timeout_is_its_own_code(self) -> None:
        code, detail = WORKER.classify_provisioning_failure(
            subprocess.TimeoutExpired(cmd=["provision"], timeout=240)
        )
        self.assertEqual(code, "provisioner_timeout")
        self.assertTrue(detail)

    def test_unrecognised_failure_keeps_the_generic_code(self) -> None:
        code, detail = WORKER.classify_provisioning_failure(RuntimeError("something entirely new"))
        self.assertEqual(code, "provisioning_failed")
        self.assertEqual(detail, "something entirely new")

    def test_detail_is_ascii_and_length_capped(self) -> None:
        _, detail = WORKER.classify_provisioning_failure(RuntimeError("naïve — " + "x" * 400))
        self.assertLessEqual(len(detail), 320)
        self.assertTrue(all(0x20 <= ord(char) <= 0x7E for char in detail))

    def test_every_code_satisfies_the_column_constraint(self) -> None:
        # error_code is checked against ^[a-z0-9_]{1,80}$; a code that fails it
        # would be silently rewritten back to provisioning_failed.
        for _, code in WORKER.PROVISIONING_FAILURE_PATTERNS:
            with self.subTest(code=code):
                self.assertRegex(code, r"^[a-z0-9_]{1,80}$")


class ProvisioningBackoffTests(unittest.TestCase):
    """Ten attempts used to burn in ~2 minutes at a 1s poll."""

    def test_backoff_grows_then_caps(self) -> None:
        self.assertEqual(WORKER.provisioning_backoff_seconds(0), 0.0)
        self.assertEqual(WORKER.provisioning_backoff_seconds(1), 30.0)
        self.assertEqual(WORKER.provisioning_backoff_seconds(2), 60.0)
        self.assertEqual(WORKER.provisioning_backoff_seconds(3), 120.0)
        self.assertEqual(WORKER.provisioning_backoff_seconds(9), 900.0)
        self.assertEqual(WORKER.provisioning_backoff_seconds(40), 900.0)

    def test_ten_attempts_now_span_more_than_an_hour(self) -> None:
        total = sum(WORKER.provisioning_backoff_seconds(n) for n in range(1, 11))
        self.assertGreater(total, 3600)

    def bridge(self) -> object:
        return object.__new__(WORKER.SupabaseBridge)

    def test_pending_rows_are_always_due(self) -> None:
        bridge = self.bridge()
        row = {"attempt_count": 4, "status": "pending", "updated_at": WORKER.iso()}
        self.assertTrue(bridge.provisioning_retry_due(row))

    def test_recently_failed_row_waits(self) -> None:
        bridge = self.bridge()
        row = {"attempt_count": 3, "status": "failed", "updated_at": WORKER.iso()}
        self.assertFalse(bridge.provisioning_retry_due(row))

    def test_failed_row_runs_once_the_backoff_elapses(self) -> None:
        bridge = self.bridge()
        long_ago = WORKER.iso(WORKER.now() - timedelta(seconds=200))
        row = {"attempt_count": 3, "status": "failed", "updated_at": long_ago}
        self.assertTrue(bridge.provisioning_retry_due(row))

    def test_unparseable_timestamp_does_not_wedge_the_queue(self) -> None:
        bridge = self.bridge()
        row = {"attempt_count": 3, "status": "failed", "updated_at": "not-a-timestamp"}
        self.assertTrue(bridge.provisioning_retry_due(row))

    def test_backed_off_row_does_not_block_the_one_behind_it(self) -> None:
        bridge = self.bridge()
        bridge.user_id = "33333333-3333-4333-8333-333333333333"
        blocked = {"attempt_count": 3, "id": "a", "status": "failed", "updated_at": WORKER.iso()}
        ready = {"attempt_count": 0, "id": "b", "status": "pending", "updated_at": WORKER.iso()}
        bridge.rest = mock.Mock(side_effect=[None, [blocked, ready], [dict(ready, status="claimed")]])

        claimed = bridge.claim_provisioning()

        self.assertIsNotNone(claimed)
        self.assertEqual(claimed["id"], "b")


if __name__ == "__main__":
    unittest.main()
