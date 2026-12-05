from __future__ import annotations

import importlib.util
import pathlib
import sys
import types
import unittest


MODULE_PATH = pathlib.Path(__file__).with_name("ensure-company-capabilities.py")
sys.modules.setdefault("yaml", types.SimpleNamespace())
SPEC = importlib.util.spec_from_file_location("ensure_company_capabilities", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class EnsureCompanyCapabilitiesTests(unittest.TestCase):
    def test_intercom_uses_runtime_secret_reference(self) -> None:
        config = {
            "mcp_servers": {
                "intercom-readonly": {
                    "command": "/opt/hermes/.venv/bin/python3",
                    "enabled": True,
                }
            }
        }
        result = MODULE.ensure_intercom_env_reference(config)
        self.assertEqual(
            result["mcp_servers"]["intercom-readonly"]["env"]["INTERCOM_ACCESS_TOKEN"],
            "${INTERCOM_ACCESS_TOKEN}",
        )

    def test_intercom_server_is_restored_when_missing(self) -> None:
        result = MODULE.ensure_intercom_env_reference({})
        self.assertEqual(
            result["mcp_servers"]["intercom-readonly"]["args"],
            ["/opt/data/tools/intercom-readonly/server.py"],
        )

    def test_github_uses_runtime_secret_reference(self) -> None:
        result = MODULE.ensure_github_env_reference({})
        server = result["mcp_servers"]["github-readonly"]
        self.assertEqual(server["args"], ["/opt/data/tools/github-readonly/server.py"])
        self.assertEqual(server["env"]["GITHUB_TOKEN"], "${GITHUB_TOKEN}")

    def test_sentry_uses_all_runtime_secret_references(self) -> None:
        result = MODULE.ensure_sentry_env_reference({})
        server = result["mcp_servers"]["sentry-readonly"]
        self.assertEqual(server["args"], ["/opt/data/tools/sentry-readonly/server.py"])
        self.assertEqual(server["env"], {
            "SENTRY_AUTH_TOKEN": "${SENTRY_AUTH_TOKEN}",
            "SENTRY_ORG": "${SENTRY_ORG}",
            "SENTRY_PROJECT": "${SENTRY_PROJECT}",
        })

    def test_readonly_servers_repair_stale_commands(self) -> None:
        config = {
            "mcp_servers": {
                "github-readonly": {
                    "command": "/old/python",
                    "args": ["/old/server.py"],
                    "enabled": False,
                }
            }
        }
        server = MODULE.ensure_github_env_reference(config)["mcp_servers"]["github-readonly"]
        self.assertEqual(server["command"], "/opt/hermes/.venv/bin/python3")
        self.assertEqual(server["args"], ["/opt/data/tools/github-readonly/server.py"])
        self.assertTrue(server["enabled"])

    def test_exa_mcp_is_restored_without_a_secret(self) -> None:
        result = MODULE.ensure_exa_mcp({})
        self.assertEqual(result["mcp_servers"]["exa"], {
            "url": "https://mcp.exa.ai/mcp",
            "connect_timeout": 60.0,
            "enabled": True,
        })

    def test_company_slack_entrance_is_explicitly_enabled(self) -> None:
        config = {"platforms": {"slack": {"enabled": False}}}
        result = MODULE.enable_company_slack_entrance(config)
        self.assertTrue(result["platforms"]["slack"]["enabled"])

    def test_company_terminal_runs_inside_its_runtime_volume(self) -> None:
        config = {"terminal": {"cwd": "/home/hermes/clawd"}}
        result = MODULE.bind_company_terminal_cwd(config)
        self.assertEqual(result["terminal"]["cwd"], "/opt/data/workspace")


if __name__ == "__main__":
    unittest.main()
