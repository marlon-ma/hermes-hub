"""A 401 from the engine must not be reported as 'unreachable'.

Regression for the 2026-08-12 company-runtime outage: the stored credential in
/opt/data/.env had drifted from the env value every caller uses, so the gateway
answered 200 on /health and 401 on everything authenticated. The reconciler
folded that into a bare "unreachable", which reads as "the container is down"
and sent the diagnosis in entirely the wrong direction.
"""
from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import runtime_reconciler as RC


def completed(stdout: str, returncode: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(["docker"], returncode, stdout, "")


class InspectHealthTests(unittest.TestCase):
    def test_healthy_engine_reports_ok(self) -> None:
        payload = '{"readiness": {"checks": {"state_db": {"status": "ok"}}}}'
        with mock.patch.object(RC, "docker_exec", return_value=completed(f"HTTPSTATUS:200\n{payload}")):
            self.assertEqual(RC.inspect_health("c"), (True, "ok"))

    def test_failed_readiness_check_is_named(self) -> None:
        payload = '{"readiness": {"checks": {"state_db": {"status": "bad"}}}}'
        with mock.patch.object(RC, "docker_exec", return_value=completed(f"HTTPSTATUS:200\n{payload}")):
            ok, note = RC.inspect_health("c")
        self.assertFalse(ok)
        self.assertEqual(note, "state_db")

    def test_401_with_shadowing_store_is_reported_as_key_drift(self) -> None:
        def fake(container, *args, **kwargs):
            script = args[-1]
            if "API_SERVER_KEY=" in script:      # the drift probe
                return completed("drifted\n")
            return completed("HTTPSTATUS:401\n{}")
        with mock.patch.object(RC, "docker_exec", side_effect=fake):
            ok, note = RC.inspect_health("c")
        self.assertFalse(ok)
        self.assertIn("auth_key_drift", note)
        # The note must point at the file that shadows the env value.
        self.assertIn("/opt/data/.env", note)

    def test_401_without_drift_is_auth_rejected_not_unreachable(self) -> None:
        def fake(container, *args, **kwargs):
            script = args[-1]
            if "API_SERVER_KEY=" in script:
                return completed("aligned\n")
            return completed("HTTPSTATUS:401\n{}")
        with mock.patch.object(RC, "docker_exec", side_effect=fake):
            ok, note = RC.inspect_health("c")
        self.assertFalse(ok)
        self.assertEqual(note, "auth_rejected")

    def test_a_dead_engine_is_still_unreachable(self) -> None:
        with mock.patch.object(RC, "docker_exec", return_value=completed("", returncode=7)):
            self.assertEqual(RC.inspect_health("c"), (False, "unreachable"))

    def test_a_5xx_is_unreachable_rather_than_auth(self) -> None:
        with mock.patch.object(RC, "docker_exec", return_value=completed("HTTPSTATUS:503\n")):
            self.assertEqual(RC.inspect_health("c"), (False, "unreachable"))


class AuthKeyDriftTests(unittest.TestCase):
    def test_no_stored_entry_is_aligned(self) -> None:
        # The healthy shape: nothing stored, so the env value is authoritative.
        with mock.patch.object(RC, "docker_exec", return_value=completed("aligned\n")):
            self.assertFalse(RC.inspect_auth_key_drift("c"))

    def test_divergent_stored_entry_is_drift(self) -> None:
        with mock.patch.object(RC, "docker_exec", return_value=completed("drifted\n")):
            self.assertTrue(RC.inspect_auth_key_drift("c"))


if __name__ == "__main__":
    unittest.main()
