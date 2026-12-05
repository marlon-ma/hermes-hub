import os
import pathlib
import tempfile
import unittest
from unittest import mock

import yaml

from hermes_runtime_worker import CompanyConfigApplier


def desired_config() -> dict:
    return {
        "agent": {"max_turns": 64, "service_tier": "priority"},
        "delegation": {
            "max_concurrent_children": 2,
            "max_iterations": 16,
            "reasoning_effort": "high",
        },
        "memory": {
            "compression_enabled": True,
            "compression_threshold": 0.8,
            "enabled": True,
            "protect_last_n": 8,
            "provider": "native",
        },
        "model": {
            "context_length": 128000,
            "default": "gpt-5.4",
            "fallback_providers": ["openrouter"],
        },
        "runtime": {
            "modal_image": "debian:bookworm",
            "terminal_backend": "modal",
            "terminal_timeout_seconds": 180,
            "tool_output_max_bytes": 300000,
            "toolsets": ["terminal", "memory"],
        },
        "safety": {
            "allow_private_urls": False,
            "approval_mode": "manual",
            "checkpoints_enabled": True,
            "redact_secrets": True,
        },
        "sessions": {
            "api_max_retries": 2,
            "gateway_timeout_seconds": 1800,
            "gateway_timeout_warning_seconds": 900,
            "notify_interval_seconds": 120,
            "reset_idle_minutes": 240,
            "reset_mode": "idle",
            "reset_notify": False,
        },
        "display": {
            "background_process_notifications": "all",
            "interim_assistant_messages": True,
            "tool_progress": "all",
        },
    }


class FakeRuntime:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail

    def target(self, _job):
        return object()

    def health_target(self, _target) -> None:
        if self.fail:
            raise RuntimeError("unhealthy")


class CompanyConfigApplierTests(unittest.TestCase):
    def make_applier(self, root: pathlib.Path) -> tuple[CompanyConfigApplier, pathlib.Path]:
        path = root / "config.yaml"
        path.write_text(
            yaml.safe_dump({
                "mcp_servers": {"intercom-readonly": {"enabled": True}},
                "platforms": {"slack": {"enabled": True}},
                "security": {"redact_secrets": True},
            }),
            encoding="utf-8",
        )
        os.chmod(path, 0o600)
        with mock.patch.dict(os.environ, {"HERMES_COMPANY_CONFIG_PATH": str(path)}):
            return CompanyConfigApplier(), path

    def test_apply_preserves_capabilities_and_enforces_platform_limits(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            applier, path = self.make_applier(pathlib.Path(directory))
            result = applier.apply(
                {"request": {"schema_version": 1, "config": desired_config()}},
                FakeRuntime(),
            )
            config = yaml.safe_load(path.read_text(encoding="utf-8"))
            self.assertTrue(result["config_file_updated"])
            self.assertTrue(config["mcp_servers"]["intercom-readonly"]["enabled"])
            self.assertTrue(config["platforms"]["slack"]["enabled"])
            self.assertTrue(config["platforms"]["api_server"]["enabled"])
            self.assertEqual(config["terminal"]["cwd"], "/opt/data/workspace")
            self.assertEqual(config["delegation"]["max_spawn_depth"], 1)
            self.assertFalse(config["delegation"]["subagent_auto_approve"])
            self.assertEqual(config["agent"]["gateway_timeout"], 1800)
            self.assertEqual(config["agent"]["api_max_retries"], 2)
            self.assertEqual(config["session_reset"], {"mode": "idle", "idle_minutes": 240, "notify": False})
            self.assertEqual(config["display"]["tool_progress"], "all")
            self.assertTrue(config["display"]["interim_assistant_messages"])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_health_failure_restores_previous_config(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            applier, path = self.make_applier(pathlib.Path(directory))
            original = path.read_text(encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                applier.apply(
                    {"request": {"schema_version": 1, "config": desired_config()}},
                    FakeRuntime(fail=True),
                )
            self.assertEqual(path.read_text(encoding="utf-8"), original)

    def test_secret_redaction_cannot_be_disabled(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            applier, _ = self.make_applier(pathlib.Path(directory))
            unsafe = desired_config()
            unsafe["safety"]["redact_secrets"] = False
            with self.assertRaisesRegex(RuntimeError, "cannot be disabled"):
                applier.merge({}, unsafe)

    def test_sessions_and_display_are_optional_for_older_payloads(self) -> None:
        """Payloads from before the session-hygiene baseline keep applying.

        When the sections are absent the runtime's existing values pass through
        untouched — absence means "no opinion", not "reset to defaults".
        """
        with tempfile.TemporaryDirectory() as directory:
            applier, _ = self.make_applier(pathlib.Path(directory))
            desired = desired_config()
            del desired["sessions"]
            del desired["display"]
            current = {
                "session_reset": {"mode": "idle", "idle_minutes": 999},
                "display": {"tool_progress": "new"},
            }
            merged = applier.merge(current, desired)
            self.assertEqual(merged["session_reset"], {"mode": "idle", "idle_minutes": 999})
            self.assertEqual(merged["display"], {"tool_progress": "new"})
            self.assertNotIn("gateway_timeout", merged["agent"])

    def test_gateway_timeout_warning_must_precede_the_timeout(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            applier, _ = self.make_applier(pathlib.Path(directory))
            invalid = desired_config()
            invalid["sessions"]["gateway_timeout_warning_seconds"] = 1800
            with self.assertRaisesRegex(RuntimeError, "warning must fire before"):
                applier.merge({}, invalid)

    def test_tool_progress_only_accepts_known_modes(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            applier, _ = self.make_applier(pathlib.Path(directory))
            invalid = desired_config()
            # YAML-1.1 false is what a bare `off` becomes; the schema insists on
            # the canonical string enum instead of relying on gateway coercion.
            invalid["display"]["tool_progress"] = False
            with self.assertRaisesRegex(RuntimeError, "tool progress mode"):
                applier.merge({}, invalid)

    def test_session_reset_bounds_are_enforced(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            applier, _ = self.make_applier(pathlib.Path(directory))
            invalid = desired_config()
            invalid["sessions"]["reset_idle_minutes"] = 5
            with self.assertRaisesRegex(RuntimeError, "idle minutes"):
                applier.merge({}, invalid)


if __name__ == "__main__":
    unittest.main()
