"""profile_multiplex_sync: the sweep that makes /p/<profile>/ answer on a runtime."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import profile_multiplex_sync as PMS


class KeyDerivationTests(unittest.TestCase):
    def test_profile_key_is_the_sha256_of_key_colon_profile(self) -> None:
        # The Hub derives the same value in TypeScript (lib/hermes/runtime-config.ts).
        self.assertEqual(
            PMS.profile_scoped_api_key("runtime-key", "researcher"),
            hashlib.sha256(b"runtime-key:researcher").hexdigest(),
        )
        self.assertEqual(
            PMS.profile_scoped_api_key("abc", "x"),
            "5fb6a4f7f0d2aeb42cb26cde2bbbcc3ed2fdb0e3c2ff1f8c48c29a1e0d0ae2a9"[:0] + hashlib.sha256(b"abc:x").hexdigest(),
        )
        self.assertNotEqual(PMS.profile_scoped_api_key("k", "a"), PMS.profile_scoped_api_key("k", "b"))


class ContainerScriptTests(unittest.TestCase):
    def test_script_parses_and_embeds_the_shared_key_list(self) -> None:
        script = PMS.container_script()
        compile(script, "<container>", "exec")
        self.assertIn(json.dumps(json.dumps(list(PMS.SHARED_ENV_KEYS))), script)
        for needle in ("multiplex_profiles", "api_server", "API_SERVER_KEY", "restart_required"):
            self.assertIn(needle, script)


class SweepTests(unittest.TestCase):
    def _runner(self, calls: list, stdout: str, returncode: int = 0):
        def run(argv, **kwargs):
            calls.append((argv, kwargs))
            return subprocess.CompletedProcess(argv, returncode, stdout, "")
        return run

    def test_only_personal_runtimes_with_containers_are_swept(self) -> None:
        calls: list = []
        sync = PMS.ProfileMultiplexSync(clock=lambda: 0.0, runner=self._runner(calls, '{"changed": ["researcher/.env"], "restart_required": false}'))
        changed = sync.run([
            SimpleNamespace(runtime_id="a" * 36, container_ref="personal-1", workspace_mode="personal"),
            SimpleNamespace(runtime_id="b" * 36, container_ref="company", workspace_mode="company"),
            SimpleNamespace(runtime_id="c" * 36, container_ref=None, workspace_mode="personal"),
        ])
        self.assertEqual(changed, 1)
        self.assertEqual(len(calls), 1)
        argv, kwargs = calls[0]
        self.assertEqual(argv[:3], ["docker", "exec", "-i"])
        self.assertIn("10000:10000", argv)
        self.assertIn("HERMES_HOME=/opt/data", argv)
        self.assertEqual(argv[-3:], ["personal-1", PMS.RUNTIME_PYTHON, "-"])
        self.assertEqual(kwargs["timeout"], PMS.EXEC_TIMEOUT_SECONDS)

    def test_a_failing_runtime_does_not_stop_the_sweep(self) -> None:
        outcomes = iter([("", 1), ('{"changed": [".env"], "restart_required": true}', 0)])

        def run(argv, **kwargs):
            stdout, code = next(outcomes)
            return subprocess.CompletedProcess(argv, code, stdout, "boom")

        sync = PMS.ProfileMultiplexSync(clock=lambda: 0.0, runner=run)
        changed = sync.run([
            SimpleNamespace(runtime_id="a" * 36, container_ref="p1", workspace_mode="personal"),
            SimpleNamespace(runtime_id="b" * 36, container_ref="p2", workspace_mode="personal"),
        ])
        self.assertEqual(changed, 1)

    def test_due_follows_the_interval(self) -> None:
        now = [0.0]
        sync = PMS.ProfileMultiplexSync(clock=lambda: now[0], runner=self._runner([], '{"changed": []}'))
        self.assertTrue(sync.due())
        sync.run([])
        self.assertFalse(sync.due())
        now[0] = sync.interval + 1
        self.assertTrue(sync.due())


if __name__ == "__main__":
    unittest.main()
