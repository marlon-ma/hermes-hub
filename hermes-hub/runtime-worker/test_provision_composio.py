"""Tests for the Composio slice of provision-employee-runtimes.py.

The invariants under test are the trust boundaries of plan review §3b
Amendment 2: the per-runtime broker token exists only when the strangler flag
is on, lives only in the sidecar-only env file, reaches the broker registry
only as a sha256 hash, and never contaminates the agent container's secrets
or any company-mode artifact.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).with_name("provision-employee-runtimes.py")
SPEC = importlib.util.spec_from_file_location("provision_employee_runtimes_composio", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

INFRA = pathlib.Path(__file__).resolve().parent.parent / "infra" / "runtime"

RUNTIME_ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
OTHER_RUNTIME_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
USER_ID = "11111111-2222-4333-8444-555555555555"


class ComposioGateTests(unittest.TestCase):
    """Composio is the only way to reach an outside app, so it defaults ON.

    It used to default off, as a strangler beside the Google/PAT/MCP
    connectors. Deleting those inverted what the default meant, and the
    consequence shipped: the env twin was never set in runtime-worker.env, so
    every worker-provisioned runtime got no connectors at all and only the one
    runtime provisioned by hand with --composio could connect anything.
    """

    def test_enabled_by_default(self) -> None:
        with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_ENABLED": ""}):
            self.assertTrue(MODULE.composio_requested(False))

    def test_env_true_enables(self) -> None:
        for value in ("true", "TRUE"):
            with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_ENABLED": value}):
                self.assertTrue(MODULE.composio_requested(False), value)

    def test_only_an_explicit_false_disables(self) -> None:
        # Turning it off must be deliberate, not a typo in an env file.
        for value in ("1", "yes", "on", "no", "0"):
            with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_ENABLED": value}):
                self.assertTrue(MODULE.composio_requested(False), value)
        for value in ("false", "FALSE"):
            with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_ENABLED": value}):
                self.assertFalse(MODULE.composio_requested(False), value)

    def test_flag_enables(self) -> None:
        with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_ENABLED": ""}):
            self.assertTrue(MODULE.composio_requested(True))

    def test_no_composio_wins_over_everything(self) -> None:
        with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_ENABLED": "true"}):
            self.assertFalse(MODULE.composio_requested(True, disabled=True))


class ComposioSecretEnvTests(unittest.TestCase):
    def test_mints_token_with_broker_url_at_0600(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "u-x-composio.env"
            token = MODULE.composio_secret_env(path)
            self.assertEqual(len(token), 64)  # secrets.token_hex(32)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            content = path.read_text(encoding="utf-8")
            self.assertIn(f"HERMES_COMPOSIO_RUNTIME_TOKEN={token}", content)
            self.assertIn("HERMES_COMPOSIO_BROKER_URL=http://composio-broker:8793", content)

    def test_rerun_keeps_the_token_stable(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "u-x-composio.env"
            first = MODULE.composio_secret_env(path)
            second = MODULE.composio_secret_env(path)
            self.assertEqual(first, second)
            content = path.read_text(encoding="utf-8")
            self.assertEqual(content.count("HERMES_COMPOSIO_RUNTIME_TOKEN="), 1)


class ComposioRegistryTests(unittest.TestCase):
    def provision(self, root: pathlib.Path, runtime_id: str = RUNTIME_ID) -> str:
        MODULE.provision_composio(
            root, slug="u-0123456789abcdef", runtime_id=runtime_id, user_id=USER_ID
        )
        env = (root / "secrets" / "u-0123456789abcdef-composio.env").read_text(encoding="utf-8")
        for line in env.splitlines():
            if line.startswith("HERMES_COMPOSIO_RUNTIME_TOKEN="):
                return line.split("=", 1)[1]
        raise AssertionError("token line missing")

    def test_registry_holds_sha256_not_the_raw_token(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            token = self.provision(root)
            registry_path = root / "composio" / "runtime-registry.json"
            self.assertEqual(registry_path.stat().st_mode & 0o777, 0o600)
            text = registry_path.read_text(encoding="utf-8")
            self.assertNotIn(token, text)
            registry = json.loads(text)
            entry = registry["runtimes"][RUNTIME_ID]
            self.assertEqual(entry["token_sha256"], hashlib.sha256(token.encode()).hexdigest())
            self.assertEqual(entry["user_id"], USER_ID)

    def test_rerun_is_idempotent_and_a_second_runtime_is_preserved(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            token = self.provision(root)
            self.assertEqual(self.provision(root), token)
            self.provision(root, runtime_id=OTHER_RUNTIME_ID)
            registry = json.loads(
                (root / "composio" / "runtime-registry.json").read_text(encoding="utf-8")
            )
            self.assertEqual(set(registry["runtimes"]), {RUNTIME_ID, OTHER_RUNTIME_ID})
            self.assertEqual(
                registry["runtimes"][RUNTIME_ID]["token_sha256"],
                hashlib.sha256(token.encode()).hexdigest(),
            )

    def test_agent_secret_file_never_gains_composio_keys(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            personal_env = root / "secrets" / "u-0123456789abcdef-personal.env"
            MODULE.secret_env(personal_env, model_gateway_enabled=True)
            before = personal_env.read_text(encoding="utf-8")
            self.provision(root)
            after = personal_env.read_text(encoding="utf-8")
            self.assertEqual(before, after)
            self.assertNotIn("COMPOSIO", after.upper())

    def test_registry_rejects_a_malformed_runtime_id(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            with self.assertRaises(ValueError):
                MODULE.provision_composio(
                    root, slug="u-x", runtime_id="not-a-uuid", user_id=USER_ID
                )


class ComposioComposeOverlayTests(unittest.TestCase):
    """The overlay wires Composio material to the tool-gateway sidecar ONLY."""

    def test_overlay_touches_only_the_tool_gateway_service(self) -> None:
        import yaml

        overlay = yaml.safe_load(
            (INFRA / "compose.personal-composio.yaml").read_text(encoding="utf-8")
        )
        self.assertEqual(set(overlay["services"]), {"personal-tool-gateway"})
        gateway = overlay["services"]["personal-tool-gateway"]
        self.assertTrue(
            any("-composio.env" in str(entry) for entry in gateway["env_file"]),
            gateway["env_file"],
        )
        self.assertIn("composio", gateway["networks"])
        self.assertEqual(
            overlay["networks"]["composio"],
            {"external": True, "name": "hermes-personal-composio-net"},
        )

    def test_base_personal_and_company_compose_carry_no_composio_material(self) -> None:
        for name in ("compose.personal.yaml", "compose.employee.yaml", "compose.personal-hawala.yaml"):
            text = (INFRA / name).read_text(encoding="utf-8").lower()
            self.assertNotIn("composio", text, name)


if __name__ == "__main__":
    unittest.main()
