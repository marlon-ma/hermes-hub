"""ensure-job-hunt registers a manifest the Hub's registrar actually accepts.

2026-09-04: the first run against production failed on every runtime with
23514 "Agent manifest skill_path is outside the runtime skills tree" because
the manifest carried a relative path. The registrar's rule (migration
20260806200000_accept_profile_skill_paths.sql) is mirrored here so the manifest
cannot drift out of it again.
"""
from __future__ import annotations

import importlib.util
import contextlib
import io
import pathlib
import re
import types
import unittest
from unittest.mock import patch

HERE = pathlib.Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("ensure_job_hunt", HERE / "ensure-job-hunt.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

# Verbatim from the migration.
SKILL_PATH_RULE = re.compile(r"^/opt/data/(skills|profiles/[a-z0-9][a-z0-9-]{1,62}/skills)/[a-z0-9][A-Za-z0-9._/-]{0,190}$")


class ManifestTests(unittest.TestCase):
    def test_skill_path_is_inside_the_runtime_skills_tree(self) -> None:
        path = MODULE.manifest()["skill_path"]
        self.assertRegex(path, SKILL_PATH_RULE)
        self.assertNotIn("..", path)

    def test_skill_path_points_at_a_skill_the_provisioner_installs(self) -> None:
        relative = MODULE.manifest()["skill_path"].removeprefix("/opt/data/skills/")
        self.assertTrue((HERE / "skills" / relative).is_file(), relative)
        self.assertTrue(relative.endswith("/SKILL.md"), relative)

    def test_manifest_carries_the_browser_toolset_and_ats_domains(self) -> None:
        manifest = MODULE.manifest()
        self.assertIn("browser", manifest["toolsets"])
        self.assertEqual(manifest["allowed_domains"], MODULE.ATS_DOMAINS)
        self.assertEqual(manifest["slug"], "job-hunt")


class ProvisioningBridge:
    def __init__(self, eligibility: dict[str, object]) -> None:
        self.eligibility = eligibility
        self.calls: list[tuple[str, str, dict]] = []
        self.installations: dict[str, str] = {}

    def rest(self, path: str, *, method: str, payload: dict) -> object:
        self.calls.append((path, method, payload))
        runtime_id = payload["target_runtime_id"]
        if path == "rpc/runtime_job_hunt_enabled":
            result = self.eligibility[runtime_id]
            if isinstance(result, Exception):
                raise result
            return result
        if path == "rpc/grant_runtime_worker_registrar":
            return None
        if path == "rpc/register_runtime_agent_definition":
            installation_id = self.installations.setdefault(runtime_id, f"installation-{runtime_id}")
            return {"installation_id": installation_id}
        raise AssertionError(f"Unexpected RPC: {path}")


class EligibilityTests(unittest.TestCase):
    def test_allowed_runtime_registers_after_check_and_preserves_idempotency(self) -> None:
        bridge = ProvisioningBridge({"allowed": True})

        self.assertEqual(MODULE.ensure(bridge, "allowed"), "installation-allowed")
        self.assertEqual(MODULE.ensure(bridge, "allowed"), "installation-allowed")

        paths = [path for path, _, _ in bridge.calls]
        self.assertEqual(paths, [
            "rpc/runtime_job_hunt_enabled",
            "rpc/grant_runtime_worker_registrar",
            "rpc/register_runtime_agent_definition",
        ] * 2)
        self.assertEqual(bridge.calls[0][1:], ("POST", {"target_runtime_id": "allowed"}))
        self.assertEqual(len(bridge.installations), 1)

    def test_denied_runtime_is_skipped_without_granting_or_registering(self) -> None:
        bridge = ProvisioningBridge({"denied": False})

        self.assertIsNone(MODULE.ensure(bridge, "denied"))

        self.assertEqual(bridge.calls, [
            ("rpc/runtime_job_hunt_enabled", "POST", {"target_runtime_id": "denied"}),
        ])
        self.assertEqual(bridge.installations, {})

    def test_malformed_eligibility_fails_without_granting_or_registering(self) -> None:
        for malformed in (None, [], {}, "true", "false", 0, 1, {"secret": "credential"}):
            with self.subTest(malformed=malformed):
                bridge = ProvisioningBridge({"runtime": malformed})

                with self.assertRaisesRegex(RuntimeError, "invalid.*eligibility") as error:
                    MODULE.ensure(bridge, "runtime")

                self.assertNotIn("credential", str(error.exception))
                self.assertEqual([path for path, _, _ in bridge.calls], ["rpc/runtime_job_hunt_enabled"])
                self.assertEqual(bridge.installations, {})

    def test_eligibility_rpc_error_fails_closed_without_exposing_error_details(self) -> None:
        bridge = ProvisioningBridge({"runtime": RuntimeError("Authorization: secret-credential")})

        with self.assertRaisesRegex(RuntimeError, "Could not verify Job Hunt eligibility") as error:
            MODULE.ensure(bridge, "runtime")

        self.assertNotIn("secret-credential", str(error.exception))
        self.assertEqual([path for path, _, _ in bridge.calls], ["rpc/runtime_job_hunt_enabled"])
        self.assertEqual(bridge.installations, {})


class MainTests(unittest.TestCase):
    def run_main(self, bridge: ProvisioningBridge, argv: list[str]) -> tuple[int, str, str]:
        stdout, stderr = io.StringIO(), io.StringIO()
        with (
            patch.object(MODULE, "HermesRuntime", return_value=types.SimpleNamespace(runtime_ids=list(bridge.eligibility))),
            patch.object(MODULE, "SupabaseBridge", return_value=bridge),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            exit_code = MODULE.main(argv)
        return exit_code, stdout.getvalue(), stderr.getvalue()

    def test_all_continues_after_denied_runtime_and_reports_skip_as_success(self) -> None:
        bridge = ProvisioningBridge({"denied": False, "allowed": True})

        exit_code, stdout, stderr = self.run_main(bridge, ["--all"])

        self.assertEqual(exit_code, 0)
        self.assertIn("job_hunt_skipped runtime=denied", stdout)
        self.assertIn("job_hunt_ready runtime=allowed installation=installation-allowed", stdout)
        self.assertNotIn("installation=None", stdout)
        self.assertEqual(stderr, "")
        self.assertEqual(bridge.installations, {"allowed": "installation-allowed"})

    def test_all_reports_eligibility_failures_and_continues_other_runtimes(self) -> None:
        bridge = ProvisioningBridge({
            "unavailable": RuntimeError("Authorization: secret-credential"),
            "malformed": None,
            "denied": False,
            "allowed": True,
        })

        exit_code, stdout, stderr = self.run_main(bridge, ["--all"])

        self.assertEqual(exit_code, 1)
        self.assertIn("job_hunt_failed runtime=unavailable", stderr)
        self.assertIn("job_hunt_failed runtime=malformed", stderr)
        self.assertNotIn("secret-credential", stderr)
        self.assertIn("job_hunt_skipped runtime=denied", stdout)
        self.assertIn("job_hunt_ready runtime=allowed installation=installation-allowed", stdout)
        self.assertEqual(bridge.installations, {"allowed": "installation-allowed"})


if __name__ == "__main__":
    unittest.main()
