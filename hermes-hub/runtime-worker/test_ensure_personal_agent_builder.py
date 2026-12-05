from __future__ import annotations

import importlib.util
import pathlib
import tempfile
import unittest

import yaml


MODULE_PATH = pathlib.Path(__file__).with_name("ensure-personal-agent-builder.py")
SPEC = importlib.util.spec_from_file_location("ensure_personal_agent_builder", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class EnsureAgentBuilderTests(unittest.TestCase):
    def test_adds_the_registry_server_to_a_config_without_mcp(self) -> None:
        config = MODULE.ensure_agent_registry_mcp({})
        self.assertEqual(config["mcp_servers"]["hawala-hub"]["url"], MODULE.AGENT_REGISTRY_MCP_URL)
        self.assertTrue(config["mcp_servers"]["hawala-hub"]["enabled"])

    def test_preserves_other_mcp_servers(self) -> None:
        config = MODULE.ensure_agent_registry_mcp({"mcp_servers": {"exa": {"url": "https://mcp.exa.ai/mcp"}}})
        self.assertIn("exa", config["mcp_servers"])
        self.assertIn("hawala-hub", config["mcp_servers"])

    def test_reenables_a_disabled_registry(self) -> None:
        config = MODULE.ensure_agent_registry_mcp(
            {"mcp_servers": {"hawala-hub": {"url": "http://stale:1/mcp", "enabled": False}}}
        )
        entry = config["mcp_servers"]["hawala-hub"]
        self.assertEqual(entry["url"], MODULE.AGENT_REGISTRY_MCP_URL)
        self.assertTrue(entry["enabled"])

    def test_rejects_a_malformed_mcp_section(self) -> None:
        with self.assertRaises(RuntimeError):
            MODULE.ensure_agent_registry_mcp({"mcp_servers": ["exa"]})

    def test_subagent_auto_approve_cannot_be_left_on(self) -> None:
        config = MODULE.ensure_bounded_delegation({"delegation": {"subagent_auto_approve": True}})
        self.assertFalse(config["delegation"]["subagent_auto_approve"])

    def test_rewrite_is_idempotent_and_preserves_file_mode(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            path.write_text(
                yaml.safe_dump({"security": {"redact_secrets": True}}, sort_keys=False),
                encoding="utf-8",
            )
            path.chmod(0o600)

            def apply() -> str:
                config = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
                MODULE.ensure_agent_registry_mcp(config)
                MODULE.ensure_bounded_delegation(config)
                MODULE.atomic_write(path, yaml.safe_dump(config, sort_keys=False))
                return path.read_text(encoding="utf-8")

            first = apply()
            second = apply()
            self.assertEqual(first, second)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertIn("redact_secrets", second)


if __name__ == "__main__":
    unittest.main()
