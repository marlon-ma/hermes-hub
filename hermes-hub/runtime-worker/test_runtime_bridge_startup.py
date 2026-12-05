from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location(
    "hermes_runtime_worker_startup_test", WORKER_PATH
)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

RUNTIME_A = "11111111-1111-4111-8111-111111111111"
RUNTIME_B = "22222222-2222-4222-8222-222222222222"


class StartupHealthProbeTests(unittest.TestCase):
    """One personal container bouncing took the bridge down for everyone.

    The probe runs before the poll loop, so raising exited the process; systemd
    restarted it straight back into the same probe. On 2026-08-06 that cycled
    six times while Slack messages sat queued for users whose runtimes were
    perfectly healthy.
    """

    def runtime(self) -> object:
        runtime = object.__new__(WORKER.HermesRuntime)
        runtime.targets = {RUNTIME_A: mock.Mock(), RUNTIME_B: mock.Mock()}
        return runtime

    def test_serving_mode_reports_an_unreachable_runtime_and_keeps_going(self) -> None:
        runtime = self.runtime()
        runtime.health_target = mock.Mock(
            side_effect=[ConnectionResetError("connection reset"), None]
        )

        self.assertEqual(runtime.health(strict=False), (RUNTIME_A,))
        self.assertEqual(runtime.health_target.call_count, 2, "a dead runtime must not skip the rest")

    def test_serving_mode_is_fine_when_every_runtime_answers(self) -> None:
        runtime = self.runtime()
        runtime.health_target = mock.Mock(return_value=None)

        self.assertEqual(runtime.health(strict=False), ())

    def test_health_only_probe_still_fails_loudly(self) -> None:
        # This is the deploy check; an unreachable runtime is the answer it was
        # asked for, so it must keep raising.
        runtime = self.runtime()
        runtime.health_target = mock.Mock(side_effect=ConnectionResetError("connection reset"))

        with self.assertRaises(ConnectionResetError):
            runtime.health(strict=True)

    def test_strict_is_the_default_so_callers_opt_in_to_leniency(self) -> None:
        runtime = self.runtime()
        runtime.health_target = mock.Mock(side_effect=WORKER.HttpFailure(503, "down"))

        with self.assertRaises(WORKER.HttpFailure):
            runtime.health()


if __name__ == "__main__":
    unittest.main()
