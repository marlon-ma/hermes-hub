from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import stat
import tempfile
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).with_name("gateway.py")
SPEC = importlib.util.spec_from_file_location("model_gateway", MODULE_PATH)
gateway = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(gateway)


class GatewayConfigTest(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.routes_path = pathlib.Path(self.directory.name) / "routes.json"
        token_hash = gateway.token_digest("runtime-token")
        self.routes_path.write_text(
            json.dumps({
                "token_hashes": {
                    token_hash: {
                        "model_source": "company",
                        "runtime_id": "runtime-1",
                        "workspace_mode": "personal",
                    }
                }
            }),
            encoding="utf-8",
        )
        self.routes_path.chmod(stat.S_IRUSR | stat.S_IWUSR)

    def tearDown(self) -> None:
        self.directory.cleanup()

    def environment(self) -> dict[str, str]:
        return {
            "COMPANY_OPENAI_API_KEY": "company-secret",
            "COMPANY_OPENAI_BASE_URL": "https://api.openai.com/v1",
            "MODEL_GATEWAY_ROUTES_FILE": str(self.routes_path),
        }

    def test_resolves_only_exact_runtime_token(self) -> None:
        routes = gateway.RouteStore(str(self.routes_path))
        self.assertEqual(routes.resolve("runtime-token")["workspace_mode"], "personal")
        self.assertIsNone(routes.resolve("wrong-token"))

    def test_rejects_routes_readable_by_group(self) -> None:
        self.routes_path.chmod(0o640)
        with self.assertRaises(RuntimeError):
            gateway.RouteStore(str(self.routes_path)).load()

    def test_company_upstream_is_allowlisted_and_path_is_not_duplicated(self) -> None:
        with mock.patch.dict(os.environ, self.environment(), clear=True):
            config = gateway.GatewayConfig()
        self.assertEqual(config.upstream_path("/v1/responses"), "/v1/responses")

    def test_company_default_model_is_read_from_env(self) -> None:
        # Regression: CONFIG.company_default_model must exist — without it a
        # personal route naming the company default crashes with AttributeError
        # and the runtime surfaces "API call failed after 3 retries".
        environment = self.environment()
        environment["COMPANY_DEFAULT_MODEL"] = "deepseek-v4-flash"
        with mock.patch.dict(os.environ, environment, clear=True):
            config = gateway.GatewayConfig()
        self.assertEqual(config.company_default_model, "deepseek-v4-flash")

    def test_rejects_non_https_company_upstream(self) -> None:
        environment = self.environment()
        environment["COMPANY_OPENAI_BASE_URL"] = "http://api.openai.com/v1"
        with mock.patch.dict(os.environ, environment, clear=True), self.assertRaises(RuntimeError):
            gateway.GatewayConfig()

    def test_codex_oauth_strips_v1_and_does_not_require_api_key(self) -> None:
        environment = self.environment()
        environment.pop("COMPANY_OPENAI_API_KEY")
        environment.update({
            "COMPANY_MODEL_AUTH_MODE": "codex_oauth",
            "COMPANY_OPENAI_BASE_URL": "https://chatgpt.com/backend-api/codex",
        })
        with mock.patch.dict(os.environ, environment, clear=True):
            config = gateway.GatewayConfig()
        self.assertEqual(
            config.upstream_path("/v1/responses"),
            "/backend-api/codex/responses",
        )

    def test_codex_headers_include_account_id_from_jwt(self) -> None:
        import base64

        payload = base64.urlsafe_b64encode(json.dumps({
            "https://api.openai.com/auth": {"chatgpt_account_id": "account-1"}
        }).encode()).decode().rstrip("=")
        headers = gateway.codex_headers(f"header.{payload}.signature")
        self.assertEqual(headers["ChatGPT-Account-ID"], "account-1")
        self.assertEqual(headers["originator"], "codex_cli_rs")

    def test_broker_allows_only_private_exact_http_upstream(self) -> None:
        environment = self.environment()
        environment.update({
            "COMPANY_MODEL_AUTH_MODE": "broker",
            "COMPANY_OPENAI_BASE_URL": "http://codex-auth-broker:8790",
            "MODEL_GATEWAY_ALLOWED_UPSTREAM_HOSTS": "codex-auth-broker",
        })
        with mock.patch.dict(os.environ, environment, clear=True):
            config = gateway.GatewayConfig()
        self.assertEqual(config.upstream_path("/v1/responses"), "/v1/responses")


class DecisionRouteTest(unittest.TestCase):
    """/v1/systemone: company-only Jev credential, never in a runtime."""

    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.routes_path = pathlib.Path(self.directory.name) / "routes.json"
        self.routes_path.write_text(json.dumps({"token_hashes": {gateway.token_digest("t"): {
            "model_source": "personal", "runtime_id": "runtime-1", "workspace_mode": "personal",
        }}}), encoding="utf-8")
        self.routes_path.chmod(0o600)

    def environment(self, **extra: str) -> dict[str, str]:
        base = {
            "COMPANY_OPENAI_API_KEY": "company-secret",
            "COMPANY_OPENAI_BASE_URL": "https://api.openai.com/v1",
            "MODEL_GATEWAY_ROUTES_FILE": str(self.routes_path),
            "MODEL_GATEWAY_ALLOWED_UPSTREAM_HOSTS": "api.openai.com,api.typesafe.ai",
        }
        base.update(extra)
        return base

    def test_unset_key_disables_decisions_without_failing_startup(self) -> None:
        with mock.patch.dict(os.environ, self.environment(), clear=True):
            config = gateway.GatewayConfig()
        self.assertIsNotNone(config)
        with mock.patch.dict(os.environ, self.environment(), clear=True):
            with self.assertRaises(RuntimeError):
                gateway.DecisionConfig(config.allowed_hosts)

    def test_decision_upstream_must_be_https_and_allowlisted(self) -> None:
        with mock.patch.dict(os.environ, self.environment(TYPESAFE_API_KEY="ts", MODEL_GATEWAY_ALLOWED_UPSTREAM_HOSTS="api.openai.com"), clear=True):
            with self.assertRaises(RuntimeError):
                gateway.DecisionConfig({"api.openai.com"})
        with mock.patch.dict(os.environ, self.environment(TYPESAFE_API_KEY="ts", JEV_UPSTREAM_BASE_URL="http://api.typesafe.ai/v1"), clear=True):
            with self.assertRaises(RuntimeError):
                gateway.DecisionConfig({"api.openai.com"})

    def test_relay_injects_company_key_and_buffers_reply(self) -> None:
        with mock.patch.dict(os.environ, self.environment(TYPESAFE_API_KEY="ts-secret"), clear=True):
            config = gateway.DecisionConfig({"api.typesafe.ai"})
        seen: dict[str, object] = {}

        class FakeUpstream:
            status = 200

            def read(self, _amount):
                return b'{"model":"jev-1","answers":{},"usage":{"input_tokens":7,"output_tokens":1}}'

            def getheader(self, _name):
                return "application/json"

        class FakeConnection:
            def __init__(self, host, port):
                seen["host"] = host
                seen["port"] = port

            def request(self, method, path, body=None, headers=None):
                seen["method"] = method
                seen["path"] = path
                seen["body"] = body
                seen["headers"] = headers

            def getresponse(self):
                return FakeUpstream()

            def close(self):
                seen["closed"] = True

        status, payload, content_type = gateway.relay_decision(
            b'{"model":"jev-latest","state":"x","questions":{}}', config, connection_factory=FakeConnection,
        )
        self.assertEqual((status, content_type), (200, "application/json"))
        self.assertEqual(seen["host"], "api.typesafe.ai")
        self.assertEqual(seen["path"], "/v1/systemone")
        self.assertEqual(seen["headers"]["Authorization"], "Bearer ts-secret")
        self.assertTrue(seen["closed"])
        model, prompt, completion = gateway._usage_fields(json.loads(payload))
        self.assertEqual((model, prompt, completion), ("jev-1", 7, 1))

    def test_decision_path_is_gated_like_every_other_endpoint(self) -> None:
        self.assertIn(("POST", "/v1/systemone"), gateway.DECISION_REQUESTS)
        self.assertIn(("POST", "/v1/systemone"), gateway.ALLOWED_REQUESTS)
        self.assertIn("/v1/systemone", gateway.METERED_PATHS)


class PersonalModelRoutingTest(unittest.TestCase):
    """BYOK plumbing: one custody path, and providers are an in-code allowlist.

    The file-reading PersonalCredentialStore that used to live here was the
    second of two competing custody paths; it is retired and the broker is the
    only one. Its resolution behaviour is covered by test_personal_routing.py.
    """

    def test_personal_upstreams_are_the_whole_allowlist(self) -> None:
        self.assertEqual(
            set(gateway.PERSONAL_PROVIDER_UPSTREAMS),
            {"anthropic", "deepseek", "openai", "openrouter"},
        )

    def test_deepseek_routes_to_its_own_host_without_a_path_prefix(self) -> None:
        # DeepSeek speaks the OpenAI wire at api.deepseek.com/v1/..., so the
        # client's own /v1 is already right — a "/v1" base would double it.
        host, base = gateway.PERSONAL_PROVIDER_UPSTREAMS["deepseek"]
        self.assertEqual(host, "api.deepseek.com")
        self.assertEqual(f"{base}/v1/chat/completions", "/v1/chat/completions")

    def test_retired_file_credential_path_is_gone(self) -> None:
        # Regression guard: reintroducing a second custody path is what let
        # DeepSeek become storable-but-unroutable.
        self.assertFalse(hasattr(gateway, "PersonalCredentialStore"))
        self.assertFalse(hasattr(gateway, "PERSONAL_MODEL_PROVIDERS"))




class DecisionUpstreamTest(unittest.TestCase):
    """The System One decision route: its own URL and key, company-paid, metered."""

    ENV = {
        "DECISION_MODEL_URL": "https://api.typesafe.ai/v1/systemone",
        "DECISION_MODEL_API_KEY": "decision-secret",
    }

    def config(self, allowed=("api.typesafe.ai",), **overrides: str | None) -> "gateway.DecisionConfig":
        environment = {**self.ENV, **{k: v for k, v in overrides.items() if v is not None}}
        for key, value in overrides.items():
            if value is None:
                environment.pop(key, None)
        with mock.patch.dict(os.environ, environment, clear=True):
            return gateway.DecisionConfig(set(allowed))

    def test_decision_endpoint_is_allowed_and_metered(self) -> None:
        self.assertIn(("POST", "/v1/systemone"), gateway.ALLOWED_REQUESTS)
        self.assertIn("/v1/systemone", gateway.METERED_PATHS)

    def test_decision_endpoint_is_post_only(self) -> None:
        self.assertNotIn(("GET", "/v1/systemone"), gateway.ALLOWED_REQUESTS)

    def test_the_configured_url_is_the_whole_target(self) -> None:
        # Providers name the endpoint differently, so nothing is joined onto
        # the URL: it is forwarded exactly as configured.
        self.assertEqual(self.config().target_path, "/v1/systemone")
        via_openrouter = self.config(
            allowed=("openrouter.ai",), DECISION_MODEL_URL="https://openrouter.ai/api/alpha/decisions"
        )
        self.assertEqual((via_openrouter.upstream.hostname, via_openrouter.target_path),
                         ("openrouter.ai", "/api/alpha/decisions"))

    def test_rejects_upstream_host_outside_the_shared_allowlist(self) -> None:
        # The decision upstream clears the same allowlist as company and
        # personal upstreams; an unlisted host must not be dialed at all.
        with self.assertRaises(RuntimeError):
            self.config(allowed=("api.openai.com",))

    def test_rejects_non_https_upstream(self) -> None:
        with self.assertRaises(RuntimeError):
            self.config(DECISION_MODEL_URL="http://api.typesafe.ai/v1/systemone")

    def test_missing_credential_is_unconfigured_not_a_partial_route(self) -> None:
        with self.assertRaises(RuntimeError):
            self.config(DECISION_MODEL_API_KEY=None)

    def test_credential_is_sent_as_bearer_and_never_the_company_key(self) -> None:
        self.assertEqual(self.config().upstream_headers()["Authorization"], "Bearer decision-secret")

    def test_spend_is_attributed_to_its_own_provider_label(self) -> None:
        self.assertEqual(self.config().provider_label, "typesafe")

    def test_decision_usage_counts_are_read_from_the_native_response(self) -> None:
        # Both TypeSafe and OpenRouter answer with input_tokens/output_tokens
        # rather than prompt/completion. The shared normalizer already covers
        # it, so metering needs no decision-specific branch.
        payload = {
            "model": "typesafe/jev-1.13-20260917",
            "answers": {"operation": {"choice": "CLICK"}},
            "usage": {"input_tokens": 90558, "output_tokens": 6325, "cost": 0.0038},
        }
        self.assertEqual(gateway._usage_fields(payload), ("typesafe/jev-1.13-20260917", 90558, 6325))


if __name__ == "__main__":
    unittest.main()
