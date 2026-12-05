"""Per-user BYO-key routing units: broker resolve + route-file stamping."""

from __future__ import annotations

import importlib.util
import io
import json
import pathlib
import tempfile
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).with_name("gateway.py")
SPEC = importlib.util.spec_from_file_location("model_gateway_pr", MODULE_PATH)
gateway = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(gateway)

ROUTES_PATH = pathlib.Path(__file__).with_name("write-runtime-routes.py")
ROUTES_SPEC = importlib.util.spec_from_file_location("write_runtime_routes", ROUTES_PATH)
write_routes = importlib.util.module_from_spec(ROUTES_SPEC)
assert ROUTES_SPEC.loader
ROUTES_SPEC.loader.exec_module(write_routes)


BROKER_ENV = {
    "HERMES_MODEL_CREDENTIAL_BROKER_URL": "http://127.0.0.1:9131/v1/credentials",
    "HERMES_MODEL_CREDENTIAL_BROKER_TOKEN": "t" * 40,
}


def broker_response(payload: dict) -> mock.MagicMock:
    body = json.dumps(payload).encode()
    response = mock.MagicMock()
    response.read.return_value = body
    response.__enter__.return_value = response
    response.__exit__.return_value = False
    return response


class ResolvePersonalCredentialTest(unittest.TestCase):
    def setUp(self) -> None:
        # Every test below shares module-level cache state (it's a hot-path
        # optimization keyed by reference string, EFF-11); reset so one
        # test's cached result can't leak into the next.
        gateway.reset_personal_credential_cache()

    def test_returns_none_without_broker_env(self) -> None:
        with mock.patch.dict("os.environ", {}, clear=True):
            self.assertIsNone(gateway.resolve_personal_credential("ref-1"))

    def test_returns_none_for_empty_or_path_shaped_reference(self) -> None:
        with mock.patch.dict("os.environ", BROKER_ENV):
            self.assertIsNone(gateway.resolve_personal_credential(""))
            self.assertIsNone(gateway.resolve_personal_credential(None))
            self.assertIsNone(gateway.resolve_personal_credential("../other"))
            self.assertIsNone(gateway.resolve_personal_credential("a/b"))
            self.assertIsNone(gateway.resolve_personal_credential("a?b=c"))
            self.assertIsNone(gateway.resolve_personal_credential("r" * 129))

    def test_resolves_provider_and_credential(self) -> None:
        payload = {
            "provider": "openrouter",
            "credential": "sk-or-secret",
            "defaultModel": "openrouter/auto",
            "userId": "user-1",
        }
        with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
            "urllib.request.urlopen", return_value=broker_response(payload)
        ) as urlopen:
            resolved = gateway.resolve_personal_credential("ref-abc")
        self.assertEqual(
            resolved,
            {
                "provider": "openrouter",
                "credential": "sk-or-secret",
                "defaultModel": "openrouter/auto",
            },
        )


class StripCompanyModelPrefixTest(unittest.TestCase):
    def test_strips_prefix_from_json_body(self) -> None:
        body = json.dumps({"model": "openai-codex/gpt-5.6-terra", "stream": True}).encode()
        rewritten = gateway.strip_company_model_prefix(body, "openai-codex/gpt-5.6-terra")
        payload = json.loads(rewritten)
        self.assertEqual(payload["model"], "gpt-5.6-terra")
        self.assertEqual(payload["stream"], True)

    def test_leaves_non_company_models_untouched(self) -> None:
        body = json.dumps({"model": "deepseek-v4-flash"}).encode()
        self.assertEqual(
            gateway.strip_company_model_prefix(body, "deepseek-v4-flash"),
            body,
        )

    def test_leaves_malformed_body_untouched(self) -> None:
        body = b"not-json"
        self.assertEqual(
            gateway.strip_company_model_prefix(body, "openai-codex/gpt-5.6-terra"),
            body,
        )

    def test_none_body_stays_none(self) -> None:
        self.assertIsNone(gateway.strip_company_model_prefix(None, "openai-codex/gpt-5.6-terra"))

    def test_broker_failure_returns_none_and_never_logs_body(self) -> None:
        with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
            "urllib.request.urlopen", side_effect=OSError("connection refused")
        ), mock.patch("sys.stdout", new_callable=io.StringIO) as stdout:
            self.assertIsNone(gateway.resolve_personal_credential("ref-abc"))
        self.assertIn("personal_credential_unavailable", stdout.getvalue())
        self.assertNotIn("connection refused", stdout.getvalue())

    def test_missing_provider_or_credential_returns_none(self) -> None:
        for index, payload in enumerate(({"provider": "openai"}, {"credential": "sk-x"}, [])):
            gateway.reset_personal_credential_cache()
            with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
                "urllib.request.urlopen", return_value=broker_response(payload)
            ):
                self.assertIsNone(gateway.resolve_personal_credential(f"ref-missing-{index}"))


class PersonalCredentialCacheTest(unittest.TestCase):
    """EFF-11: 60s positive / 15s negative in-process TTL cache, keyed by reference."""

    def setUp(self) -> None:
        gateway.reset_personal_credential_cache()

    def test_positive_result_is_served_from_cache_within_ttl(self) -> None:
        payload = {"provider": "openai", "credential": "sk-cached"}
        with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
            "urllib.request.urlopen", return_value=broker_response(payload)
        ) as urlopen, mock.patch("time.monotonic", side_effect=[0.0, 0.0, 30.0]):
            first = gateway.resolve_personal_credential("ref-cache")
            second = gateway.resolve_personal_credential("ref-cache")
        self.assertEqual(first, second)
        self.assertEqual(urlopen.call_count, 1)

    def test_positive_cache_expires_after_60_seconds(self) -> None:
        payload = {"provider": "openai", "credential": "sk-cached"}
        with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
            "urllib.request.urlopen", return_value=broker_response(payload)
        ) as urlopen, mock.patch("time.monotonic", side_effect=[0.0, 0.0, 61.0, 61.0]):
            gateway.resolve_personal_credential("ref-cache-expiring")
            gateway.resolve_personal_credential("ref-cache-expiring")
        self.assertEqual(urlopen.call_count, 2)

    def test_negative_result_is_served_from_cache_briefly(self) -> None:
        with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
            "urllib.request.urlopen", side_effect=OSError("down")
        ) as urlopen, mock.patch("time.monotonic", side_effect=[0.0, 0.0, 5.0]):
            self.assertIsNone(gateway.resolve_personal_credential("ref-neg"))
            self.assertIsNone(gateway.resolve_personal_credential("ref-neg"))
        self.assertEqual(urlopen.call_count, 1)

    def test_negative_cache_expires_after_15_seconds(self) -> None:
        with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
            "urllib.request.urlopen", side_effect=OSError("down")
        ) as urlopen, mock.patch("time.monotonic", side_effect=[0.0, 0.0, 16.0, 16.0]):
            gateway.resolve_personal_credential("ref-neg-expiring")
            gateway.resolve_personal_credential("ref-neg-expiring")
        self.assertEqual(urlopen.call_count, 2)

    def test_cache_is_keyed_per_reference(self) -> None:
        payload = {"provider": "openai", "credential": "sk-a"}
        with mock.patch.dict("os.environ", BROKER_ENV), mock.patch(
            "urllib.request.urlopen", return_value=broker_response(payload)
        ) as urlopen, mock.patch("time.monotonic", side_effect=[0.0, 0.0, 0.0, 0.0]):
            gateway.resolve_personal_credential("ref-one")
            gateway.resolve_personal_credential("ref-two")
        self.assertEqual(urlopen.call_count, 2)


class ResolvePersonalUpstreamTest(unittest.TestCase):
    """SEC-2 (fail closed) + SEC-3 (personal upstream host allowlist)."""

    def test_unresolved_credential_fails_closed(self) -> None:
        with mock.patch.object(gateway, "resolve_personal_credential", return_value=None):
            with self.assertRaises(gateway.PersonalRoutingUnavailable) as ctx:
                gateway.resolve_personal_upstream({"broker_reference": "ref-1"}, {"api.openai.com"})
        self.assertEqual(ctx.exception.reason, "unresolved")

    def test_unsupported_provider_fails_closed(self) -> None:
        # Google is stored by the broker but not wired for routing (Gemini is
        # not OpenAI-wire on this path) — must fail closed, never silently
        # fall back to spending the company key. Anthropic used to be the
        # example here; it routes now via the OpenAI compatibility layer.
        with mock.patch.object(
            gateway,
            "resolve_personal_credential",
            return_value={"provider": "google", "credential": "sk-x", "defaultModel": None},
        ):
            with self.assertRaises(gateway.PersonalRoutingUnavailable) as ctx:
                gateway.resolve_personal_upstream({"broker_reference": "ref-1"}, {"api.openai.com"})
        self.assertEqual(ctx.exception.reason, "provider_unsupported")

    def test_anthropic_routes_over_the_openai_compatibility_layer(self) -> None:
        with mock.patch.object(
            gateway,
            "resolve_personal_credential",
            return_value={"provider": "anthropic", "credential": "sk-ant", "defaultModel": None},
        ):
            provider, upstream, headers = gateway.resolve_personal_upstream(
                {"broker_reference": "ref-1"}, {"api.anthropic.com"}
            )
        self.assertEqual(provider, "anthropic")
        # Compat layer lives at https://api.anthropic.com/v1/chat/completions,
        # so the client's own /v1 is already correct — no base prefix.
        self.assertEqual(upstream, ("api.anthropic.com", ""))
        # Bearer, not the native API's x-api-key.
        self.assertEqual(headers["Authorization"], "Bearer sk-ant")
        self.assertNotIn("x-api-key", {name.lower(): name for name in headers})

    def test_upstream_host_must_be_allowlisted(self) -> None:
        with mock.patch.object(
            gateway,
            "resolve_personal_credential",
            return_value={"provider": "openrouter", "credential": "sk-or", "defaultModel": None},
        ):
            with self.assertRaises(gateway.PersonalRoutingUnavailable) as ctx:
                # allowlist only has the openai host, not openrouter.ai.
                gateway.resolve_personal_upstream({"broker_reference": "ref-1"}, {"api.openai.com"})
        self.assertEqual(ctx.exception.reason, "upstream_not_allowlisted")

    def test_resolves_when_provider_supported_and_host_allowlisted(self) -> None:
        with mock.patch.object(
            gateway,
            "resolve_personal_credential",
            return_value={"provider": "openai", "credential": "sk-good", "defaultModel": None},
        ):
            provider, upstream, headers = gateway.resolve_personal_upstream(
                {"broker_reference": "ref-1"}, {"api.openai.com", "openrouter.ai"}
            )
        self.assertEqual(provider, "openai")
        self.assertEqual(upstream, ("api.openai.com", ""))
        self.assertEqual(headers["Authorization"], "Bearer sk-good")


class PersonalUpstreamTest(unittest.TestCase):
    def test_v1_serves_only_openai_wire_providers(self) -> None:
        # anthropic/google are stored by the broker but deliberately NOT
        # routed in v1 (not OpenAI-wire-compatible) — they must fall back.
        # deepseek IS OpenAI-wire, and had its own file-based custody path
        # until that was retired into this one.
        self.assertEqual(
            set(gateway.PERSONAL_PROVIDER_UPSTREAMS),
            {"anthropic", "deepseek", "openai", "openrouter"},
        )

    def test_upstream_bases_produce_correct_paths(self) -> None:
        host, base = gateway.PERSONAL_PROVIDER_UPSTREAMS["openai"]
        self.assertEqual((host, f"{base}/v1/chat/completions"), ("api.openai.com", "/v1/chat/completions"))
        host, base = gateway.PERSONAL_PROVIDER_UPSTREAMS["openrouter"]
        self.assertEqual((host, f"{base}/v1/chat/completions"), ("openrouter.ai", "/api/v1/chat/completions"))
        host, base = gateway.PERSONAL_PROVIDER_UPSTREAMS["deepseek"]
        self.assertEqual((host, f"{base}/v1/chat/completions"), ("api.deepseek.com", "/v1/chat/completions"))

    def test_personal_headers_are_bearer_only(self) -> None:
        headers = gateway.personal_provider_headers("sk-secret")
        self.assertEqual(headers["Authorization"], "Bearer sk-secret")
        self.assertNotIn("ChatGPT-Account-ID", headers)


class WriteRuntimeRoutesTest(unittest.TestCase):
    def run_main(self, specs: list[str], output: pathlib.Path) -> dict:
        argv = ["write-runtime-routes.py", "--output", str(output)]
        for spec in specs:
            argv.extend(["--runtime", spec])
        with mock.patch("sys.argv", argv):
            self.assertEqual(write_routes.main(), 0)
        return json.loads(output.read_text(encoding="utf-8"))["token_hashes"]

    def test_company_default_and_personal_stamp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            env_a = root / "a.env"
            env_b = root / "b.env"
            env_a.write_text("", encoding="utf-8")
            env_b.write_text("", encoding="utf-8")
            routes = self.run_main(
                [
                    f"rt-a,company,{env_a}",
                    f"rt-b,personal,{env_b},personal,ref-xyz,openrouter",
                ],
                root / "routes.json",
            )
        by_runtime = {route["runtime_id"]: route for route in routes.values()}
        self.assertEqual(by_runtime["rt-a"]["model_source"], "company")
        self.assertNotIn("broker_reference", by_runtime["rt-a"])
        self.assertEqual(
            by_runtime["rt-b"],
            {
                "model_source": "personal",
                "runtime_id": "rt-b",
                "workspace_mode": "personal",
                "broker_reference": "ref-xyz",
                "provider": "openrouter",
            },
        )

    def test_personal_without_reference_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            env_file = root / "a.env"
            env_file.write_text("", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                self.run_main(
                    [f"rt-a,personal,{env_file},personal"], root / "routes.json"
                )


if __name__ == "__main__":
    unittest.main()
