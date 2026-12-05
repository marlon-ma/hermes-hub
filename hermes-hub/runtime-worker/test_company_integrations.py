import asyncio
import importlib.util
import json
import pathlib
import tempfile
import unittest


HELPER_PATH = pathlib.Path(__file__).with_name("company_integration_helper.py")
HELPER_SPEC = importlib.util.spec_from_file_location("company_integration_helper_test", HELPER_PATH)
HELPER = importlib.util.module_from_spec(HELPER_SPEC)
assert HELPER_SPEC and HELPER_SPEC.loader
HELPER_SPEC.loader.exec_module(HELPER)

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("company_integration_worker_test", WORKER_PATH)
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER_SPEC.loader.exec_module(WORKER)


class CompanyIntegrationTests(unittest.TestCase):
    def test_official_provider_endpoints_are_locked(self) -> None:
        self.assertEqual(
            HELPER.PROVIDERS["github"]["url"],
            "https://api.githubcopilot.com/mcp/readonly",
        )
        self.assertEqual(
            HELPER.PROVIDERS["notion"]["url"],
            "https://mcp.notion.com/mcp",
        )
        self.assertEqual(
            HELPER.provider_config("notion", auth="oauth")["tools"]["include"],
            ["notion-search", "notion-fetch", "search", "fetch"],
        )

    def test_file_oauth_flow_validates_state(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            original_root = HELPER.STATE_ROOT
            HELPER.STATE_ROOT = pathlib.Path(directory)
            try:
                flow = HELPER.FileOAuthFlow("notion", "https://hub.example/callback")
                asyncio.run(flow.publish_authorization_url(
                    "https://provider.example/authorize?state=expected&client_id=abc",
                ))
                HELPER.atomic_json(flow.root / "callback.json", {
                    "code": "authorization-code",
                    "error": "",
                    "state": "expected",
                })
                self.assertEqual(
                    asyncio.run(flow.wait_for_callback(timeout=0.2)),
                    ("authorization-code", "expected"),
                )
            finally:
                HELPER.STATE_ROOT = original_root

    def test_token_is_stdin_only_not_process_arguments(self) -> None:
        target = object.__new__(WORKER.RuntimeTarget)
        target.container_ref = "hermes-company"
        token = "github_pat_" + "x" * 40
        command, stdin = WORKER.HermesRuntime._company_connection_command(target, {
            "operation": "connect_token",
            "provider": "github",
            "request": {"token": token},
        })
        self.assertNotIn(token, command)
        self.assertEqual(json.loads(stdin or "{}"), {"token": token})
        self.assertIn("/opt/data/.hub/company_integration_helper.py", command)

    def test_worker_rejects_non_https_callback(self) -> None:
        target = object.__new__(WORKER.RuntimeTarget)
        target.container_ref = "hermes-company"
        with self.assertRaisesRegex(RuntimeError, "Invalid Company OAuth"):
            WORKER.HermesRuntime._company_connection_command(target, {
                "operation": "authorize_start",
                "provider": "notion",
                "request": {"redirect_uri": "http://public.example/callback"},
            })


if __name__ == "__main__":
    unittest.main()
