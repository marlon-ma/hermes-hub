import importlib
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

TOKEN = "test-model-broker-token-at-least-32-bytes"
USER_ID = "8c50b2aa-97a5-4b0b-8f6a-2f6f6f0f0aa1"
ORG_ID = "0d9f9d1e-64f7-4bd0-8f4e-3d3d3d3d3d3d"
# Deliberately fake-looking fixture credential.
FIXTURE_KEY = "unit-test-model-key-000000004f2a"


class ModelCredentialBrokerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        with mock.patch.dict(os.environ, {
            "HERMES_MODEL_CREDENTIAL_BROKER_TOKEN": TOKEN,
            "HERMES_MODEL_CREDENTIAL_STORE": cls.temp.name,
        }):
            import model_credential_broker

            cls.broker = importlib.reload(model_credential_broker)
        from http.server import ThreadingHTTPServer

        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), cls.broker.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.temp.cleanup()

    def request(self, method, path, payload=None, token=TOKEN):
        data = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(f"{self.base}{path}", data=data, method=method)
        if token is not None:
            request.add_header("Authorization", f"Bearer {token}")
        if data is not None:
            request.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read())

    def store(self, provider="anthropic"):
        with mock.patch.object(self.broker, "validate_credential", return_value="valid"):
            return self.request("POST", "/v1/credentials", {
                "provider": provider, "credential": FIXTURE_KEY,
                "userId": USER_ID, "organizationId": ORG_ID,
            })

    def test_requires_bearer_token(self):
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.request("POST", "/v1/credentials", {}, token="wrong")
        self.assertEqual(raised.exception.code, 401)

    def test_store_validates_then_persists_0600_and_returns_reference(self):
        status, payload = self.store()
        self.assertEqual(status, 201)
        self.assertTrue(payload["brokerReference"])
        self.assertEqual(payload["accountHint"], f"{FIXTURE_KEY[:3]}…{FIXTURE_KEY[-4:]}")
        self.assertEqual(payload["defaultModel"], "claude-sonnet-5")
        stored = Path(self.temp.name) / USER_ID / "anthropic.json"
        self.assertTrue(stored.is_file())
        self.assertEqual(stored.stat().st_mode & 0o777, 0o600)
        self.assertEqual(stored.parent.stat().st_mode & 0o777, 0o700)

    def test_rejected_credential_is_never_stored(self):
        with mock.patch.object(self.broker, "validate_credential", return_value="rejected"):
            with self.assertRaises(urllib.error.HTTPError) as raised:
                self.request("POST", "/v1/credentials", {
                    "provider": "openai", "credential": FIXTURE_KEY,
                    "userId": USER_ID, "organizationId": ORG_ID,
                })
        self.assertEqual(raised.exception.code, 502)
        self.assertFalse((Path(self.temp.name) / USER_ID / "openai.json").is_file())

    def test_repaste_keeps_reference_stable(self):
        _status, first = self.store("openrouter")
        _status, second = self.store("openrouter")
        self.assertEqual(first["brokerReference"], second["brokerReference"])

    def test_resolve_and_validate_and_delete(self):
        _status, stored = self.store("google")
        reference = stored["brokerReference"]

        status, resolved = self.request("GET", f"/v1/credentials/{reference}")
        self.assertEqual(status, 200)
        self.assertEqual(resolved["provider"], "google")
        self.assertEqual(resolved["credential"], FIXTURE_KEY)
        self.assertEqual(resolved["userId"], USER_ID)

        with mock.patch.object(self.broker, "validate_credential", return_value="valid"):
            status, checked = self.request("POST", f"/v1/credentials/{reference}/validate")
        self.assertEqual(status, 200)
        self.assertTrue(checked["ok"])

        with mock.patch.object(self.broker, "validate_credential", return_value="rejected"):
            with self.assertRaises(urllib.error.HTTPError) as raised:
                self.request("POST", f"/v1/credentials/{reference}/validate")
        self.assertEqual(raised.exception.code, 502)

        status, removed = self.request("DELETE", f"/v1/credentials/{reference}")
        self.assertTrue(removed["removed"])
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.request("GET", f"/v1/credentials/{reference}")
        self.assertEqual(raised.exception.code, 404)

    def test_invalid_reference_shape_is_not_found(self):
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.request("GET", "/v1/credentials/../../etc/passwd")
        self.assertIn(raised.exception.code, (404, 400))

    def test_healthz_is_unauthenticated(self):
        with urllib.request.urlopen(f"{self.base}/healthz", timeout=5) as response:
            self.assertEqual(response.status, 200)


if __name__ == "__main__":
    unittest.main()
