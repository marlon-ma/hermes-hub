import io
import json
import unittest
import urllib.error
from unittest import mock

from jev_decisions.client import JevClient, JevError, Transport, resolve_transport
from jev_decisions.redact import find_secrets, redact_contacts

QUESTIONS = {"urgent": {"type": "noul", "instructions": "Urgent?"}}


class FakeResponse(io.BytesIO):
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()
        return False


def answer(payload: dict) -> FakeResponse:
    return FakeResponse(json.dumps(payload).encode("utf-8"))


def http_error(status: int, retry_after: str | None = None) -> urllib.error.HTTPError:
    headers = {"Retry-After": retry_after} if retry_after else {}
    return urllib.error.HTTPError("https://api.typesafe.ai/v1/systemone", status, "err", headers, io.BytesIO(b"{}"))


class ResolveTransportTests(unittest.TestCase):
    def test_direct_key_wins(self) -> None:
        env = {"TYPESAFE_API_KEY": "ts-key", "MODEL_GATEWAY_RUNTIME_TOKEN": "rt", "OPENAI_BASE_URL": "http://model-gateway:8787/v1"}
        transport = resolve_transport(lambda name: env.get(name, ""))
        self.assertEqual(transport.label, "typesafe")
        self.assertEqual(transport.endpoint, "https://api.typesafe.ai/v1/systemone")
        self.assertEqual(transport.bearer, "ts-key")

    def test_gateway_transport_derives_from_openai_base_url(self) -> None:
        env = {"MODEL_GATEWAY_RUNTIME_TOKEN": "rt", "OPENAI_BASE_URL": "http://model-gateway:8787/v1/"}
        transport = resolve_transport(lambda name: env.get(name, ""))
        self.assertEqual(transport.label, "gateway")
        self.assertEqual(transport.endpoint, "http://model-gateway:8787/v1/systemone")
        self.assertEqual(transport.bearer, "rt")

    def test_nothing_configured_is_none(self) -> None:
        self.assertIsNone(resolve_transport(lambda _name: ""))
        # A runtime token without a base URL cannot know where the gateway is.
        self.assertIsNone(resolve_transport(lambda name: "rt" if name == "MODEL_GATEWAY_RUNTIME_TOKEN" else ""))

    def test_endpoint_override(self) -> None:
        env = {"MODEL_GATEWAY_RUNTIME_TOKEN": "rt"}
        transport = resolve_transport(lambda name: env.get(name, ""), endpoint_override="http://gw:1/v1/systemone")
        self.assertEqual(transport.endpoint, "http://gw:1/v1/systemone")


class JevClientTests(unittest.TestCase):
    def client(self, opener, **kwargs) -> JevClient:
        transport = Transport("typesafe", "https://api.typesafe.ai/v1/systemone", "secret-key")
        return JevClient(transport, opener=opener, sleep=lambda _s: None, **kwargs)

    def test_sends_contract_request_with_bearer_and_parses_answer(self) -> None:
        captured = {}

        def opener(request, timeout):
            captured["request"] = request
            captured["timeout"] = timeout
            return answer({"model": "jev-1", "answers": {"urgent": {"type": "noul", "noul": 0.9}}, "usage": {"input_tokens": 5, "output_tokens": 1}})

        result = self.client(opener).evaluate({"ticket": "down"}, QUESTIONS)
        request = captured["request"]
        self.assertEqual(request.get_header("Authorization"), "Bearer secret-key")
        body = json.loads(request.data.decode("utf-8"))
        self.assertEqual(body["model"], "jev-latest")
        self.assertEqual(body["state"], {"ticket": "down"})
        self.assertEqual(body["questions"]["urgent"]["type"], "noul")
        self.assertEqual(captured["timeout"], 8.0)
        self.assertEqual(result["answers"]["urgent"]["noul"], 0.9)
        self.assertEqual(result["model"], "jev-1")
        self.assertEqual(result["transport"], "typesafe")
        self.assertIn("latency_ms", result)

    def test_refuses_state_that_carries_a_secret(self) -> None:
        opener = mock.Mock()
        with self.assertRaises(JevError) as caught:
            self.client(opener).evaluate("token sk_live_abcdefghijklmnop", QUESTIONS)
        self.assertEqual(caught.exception.code, "secret_pattern")
        opener.assert_not_called()

    def test_redacts_contacts_before_sending(self) -> None:
        captured = {}

        def opener(request, timeout):
            captured["body"] = json.loads(request.data.decode("utf-8"))
            return answer({"answers": {"urgent": {"noul": 0.1}}})

        self.client(opener).evaluate({"note": "mail alice@example.com card 4111 1111 1111 1111"}, QUESTIONS)
        self.assertEqual(captured["body"]["state"], {"note": "mail [REDACTED:email] card [REDACTED:card]"})

    def test_retries_only_429_and_529_bounded(self) -> None:
        calls = {"n": 0}

        def opener(_request, timeout):
            calls["n"] += 1
            if calls["n"] < 3:
                raise http_error(429, retry_after="0")
            return answer({"answers": {"urgent": {"noul": 0.2}}})

        self.client(opener, max_retries=2).evaluate("x", QUESTIONS)
        self.assertEqual(calls["n"], 3)

        calls["n"] = 0
        with self.assertRaises(JevError) as caught:
            self.client(opener, max_retries=1).evaluate("x", QUESTIONS)
        self.assertEqual(caught.exception.code, "rate_limited")
        self.assertEqual(calls["n"], 2)

    def test_http_errors_become_safe_codes(self) -> None:
        for status, code in ((401, "unauthorized"), (400, "rejected"), (500, "upstream_error")):
            def opener(_request, timeout, status=status):
                raise http_error(status)
            with self.assertRaises(JevError) as caught:
                self.client(opener).evaluate("x", QUESTIONS)
            self.assertEqual(caught.exception.code, code)
            self.assertNotIn("secret-key", str(caught.exception))

    def test_network_failure_and_bad_json_are_reported_not_raised_raw(self) -> None:
        def unreachable(_request, timeout):
            raise urllib.error.URLError("dns")
        with self.assertRaises(JevError) as caught:
            self.client(unreachable).evaluate("x", QUESTIONS)
        self.assertEqual(caught.exception.code, "network")

        def garbage(_request, timeout):
            return FakeResponse(b"<html>")
        with self.assertRaises(JevError) as caught:
            self.client(garbage).evaluate("x", QUESTIONS)
        self.assertEqual(caught.exception.code, "contract_error")

    def test_direct_transport_requires_https_but_gateway_may_be_http(self) -> None:
        with self.assertRaises(JevError):
            JevClient(Transport("typesafe", "http://api.typesafe.ai/v1/systemone", "k"))
        JevClient(Transport("gateway", "http://model-gateway:8787/v1/systemone", "k"))

    def test_timeout_is_clamped(self) -> None:
        self.assertEqual(self.client(mock.Mock(), timeout_seconds=0).timeout, 1.0)
        self.assertEqual(self.client(mock.Mock(), timeout_seconds=900).timeout, 60.0)


class RedactionTests(unittest.TestCase):
    def test_secret_shapes_are_detected(self) -> None:
        self.assertEqual(find_secrets("AKIAABCDEFGHIJKLMNOP"), ["aws_key"])
        self.assertIn("jwt", find_secrets("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghijklmnop"))
        self.assertIn("bearer", find_secrets("Authorization: Bearer abcdefghijklmnopqrstu"))
        self.assertEqual(find_secrets("plain ticket text"), [])

    def test_only_luhn_valid_digit_runs_are_cards(self) -> None:
        self.assertEqual(redact_contacts("ref 1234567890123"), "ref 1234567890123")
        self.assertEqual(redact_contacts("card 4111111111111111"), "card [REDACTED:card]")


if __name__ == "__main__":
    unittest.main()
