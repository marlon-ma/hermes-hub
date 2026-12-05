"""`hermes doctor` is advisory: slow or skipped must never read as a failed runtime.

2026-09-04: after the fleet rolled to v0.21, the updater's one-shot convergence
gate ran `hermes doctor` in every container. The new doctor runs `npm audit`
(3 x 30s, waiting out the egress block) and took ~110s against a 90s timeout;
the TimeoutExpired escaped inspect_doctor, the runtime was logged as
"failed TimeoutExpired", the gate returned 2, and a healthy release rolled back.
"""
from __future__ import annotations

import subprocess
import sys
from collections import defaultdict
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import runtime_reconciler as RC


def completed(stdout: str, returncode: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(["docker"], returncode, stdout, "")


def timed_out(*args, **kwargs):
    raise subprocess.TimeoutExpired(cmd=["docker"], timeout=kwargs.get("timeout", 0))


class InspectDoctorTests(unittest.TestCase):
    def test_a_slow_doctor_is_reported_as_info_not_raised(self) -> None:
        with mock.patch.object(RC, "docker_exec", side_effect=timed_out):
            ok, note, severity = RC.inspect_doctor("c")
        self.assertTrue(ok)
        self.assertTrue(note.startswith("doctor:timeout("))
        self.assertEqual(severity, "info")

    def test_doctor_gets_the_widened_budget(self) -> None:
        with mock.patch.object(RC, "docker_exec", return_value=completed("all good")) as exec_:
            RC.inspect_doctor("c")
        self.assertGreaterEqual(exec_.call_args.kwargs["timeout"], 180)

    def test_a_crashing_doctor_still_triggers_repair(self) -> None:
        with mock.patch.object(RC, "docker_exec", return_value=completed("boom", returncode=1)):
            self.assertEqual(RC.inspect_doctor("c"), (False, "doctor_crash", "repair"))

    def test_issue_count_is_surfaced_as_info(self) -> None:
        with mock.patch.object(RC, "docker_exec", return_value=completed("Found 3 issues")):
            self.assertEqual(RC.inspect_doctor("c"), (True, "doctor:issues(3)", "info"))


class InspectMonitoringTests(unittest.TestCase):
    def test_a_slow_monitoring_status_is_a_note_not_an_exception(self) -> None:
        with mock.patch.object(RC, "docker_exec", side_effect=timed_out):
            self.assertEqual(RC.inspect_monitoring("c"), "timeout")


class OneShotSkipsDoctorTests(unittest.TestCase):
    """reconcile_runtime(doctor=False) never shells out to `hermes doctor`."""

    def _reconcile(self, doctor: bool) -> str:
        calls: list[tuple] = []

        def fake_exec(container, *args, **kwargs):
            calls.append(args)
            if args[:2] == ("hermes", "doctor"):
                return completed("", returncode=1)   # would demand repair if consulted
            return completed("")

        with mock.patch.object(RC, "manifest", return_value=defaultdict(list)), \
             mock.patch.object(RC, "inspect_agent_reach", return_value=(True, "ok")), \
             mock.patch.object(RC, "inspect_unsupported_skills", return_value=True), \
             mock.patch.object(RC, "inspect_health", return_value=(True, "ok")), \
             mock.patch.object(RC, "inspect_runtime_write", return_value=(True, "ok")), \
             mock.patch.object(RC, "inspect_monitoring", return_value="enabled"), \
             mock.patch.object(RC, "docker_exec", side_effect=fake_exec):
            status, _ = RC.reconcile_runtime(
                "c", Path("/lib"), Path("/data"), apply=True, personal=False, iteration=0, doctor=doctor,
            )
        self.doctor_calls = [c for c in calls if c[:2] == ("hermes", "doctor")]
        return status

    def test_doctor_disabled_means_no_doctor_exec_and_a_clean_status(self) -> None:
        status = self._reconcile(doctor=False)
        self.assertEqual(self.doctor_calls, [])
        self.assertTrue(status.startswith("ok "), status)

    def test_doctor_enabled_on_a_doctor_iteration_still_consults_it(self) -> None:
        status = self._reconcile(doctor=True)
        # inspect, `doctor --fix`, then the post-repair verify
        self.assertEqual([c[2:3] for c in self.doctor_calls], [(), ("--fix",), ()])
        self.assertTrue(status.startswith("still_drifted:doctor") or "repaired" in status, status)


if __name__ == "__main__":
    unittest.main()
