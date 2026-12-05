import importlib
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock


RUNTIME_ID = "5ca1ab1e-0000-4000-8000-000000000658"
COMPANY_RUNTIME_ID = "c9010203-0405-4607-8809-0a0b0c0d0e0f"
NEW_RUNTIME_ID = "22222222-3333-4444-8555-666666666666"
TOKEN = "test-broker-token-that-is-at-least-32-bytes"
INSTALLATION_ID = "a1111111-2222-4333-8444-555555555555"


class FakeTarget:
    def __init__(self, workspace_mode):
        self.workspace_mode = workspace_mode


class FakeRuntime:
    runtime_ids = (RUNTIME_ID, COMPANY_RUNTIME_ID)

    def __init__(self):
        self.jobs = []
        self.targets = {
            RUNTIME_ID: FakeTarget("personal"),
            COMPANY_RUNTIME_ID: FakeTarget("company"),
        }

    def run_connection(self, job):
        self.jobs.append(job)
        return {"connected": True}

    def run_company_connection(self, job):
        self.jobs.append(job)
        return {"connected": True, "company": True}

    def run_lifecycle_control(self, job):
        self.jobs.append(job)
        return {"status": "paused", "scheduled_work_blocked": True}


def write_targets(path, runtime_ids):
    path.write_text(json.dumps({runtime_id: {
        "api_key": "test", "base_url": "http://127.0.0.1:9999", "container_ref": "runtime", "profile": "default",
    } for runtime_id in runtime_ids}))
    os.chmod(path, 0o600)


class ConnectionBrokerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        target = Path(cls.temp.name) / "targets.json"
        write_targets(target, (RUNTIME_ID,))
        cls.env = mock.patch.dict(os.environ, {
            "HERMES_CONNECTION_BROKER_TOKEN": TOKEN,
            "HERMES_RUNTIME_TARGETS_FILE": str(target),
        })
        cls.env.start()
        cls.broker = importlib.import_module("connection_broker")
        cls.fake = FakeRuntime()
        # Prime the runtime cache with the fake, stamped against the current
        # targets file so get_runtime() keeps serving it (the file never changes
        # during these tests).
        cls.broker._RUNTIME = cls.fake
        cls.broker._RUNTIME_STAMP = cls.broker._targets_stamp()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), cls.broker.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.server.server_port}/v1/connection"
        cls.lifecycle_url = f"http://127.0.0.1:{cls.server.server_port}/v1/runtime-control"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.broker._RUNTIME = None
        cls.broker._RUNTIME_STAMP = None
        cls.env.stop()
        cls.temp.cleanup()

    def post(self, payload, token=TOKEN):
        return self.post_to(self.url, payload, token)

    def post_to(self, url, payload, token=TOKEN):
        request = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST")
        request.add_header("Authorization", f"Bearer {token}")
        request.add_header("Content-Type", "application/json")
        return urllib.request.urlopen(request, timeout=2)

    def test_routes_exact_runtime_without_exposing_container(self):
        with self.post({
            "kind": "personal", "runtime_id": RUNTIME_ID, "provider": "profile_memory",
            "operation": "status", "request": {},
        }) as response:
            self.assertEqual(json.loads(response.read())["result"], {"connected": True})
        self.assertEqual(self.fake.jobs[-1]["runtime_id"], RUNTIME_ID)
        self.assertNotIn("container_ref", self.fake.jobs[-1])

    def test_rejects_wrong_token(self):
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.post({"runtime_id": RUNTIME_ID}, token="wrong")
        self.assertEqual(raised.exception.code, 401)

    def test_rejects_unconfigured_runtime(self):
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.post({
                "kind": "personal", "runtime_id": "11111111-1111-4111-8111-111111111111",
                "provider": "profile_memory", "operation": "status", "request": {},
            })
        self.assertEqual(raised.exception.code, 403)

    def test_runtime_control_rejects_unauthorized_request_without_executing(self):
        before = len(self.fake.jobs)
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.post_to(self.lifecycle_url, {
                "action": "pause", "installation_id": INSTALLATION_ID,
                "profile": "fintech-digest", "runtime_id": RUNTIME_ID,
            }, token="wrong")
        self.assertEqual(raised.exception.code, 401)
        self.assertEqual(len(self.fake.jobs), before)

    def test_runtime_control_rejects_invalid_identifiers_without_executing(self):
        before = len(self.fake.jobs)
        for payload in (
            {"action": "pause", "installation_id": "not-a-uuid", "profile": "fintech-digest", "runtime_id": RUNTIME_ID},
            {"action": "pause", "installation_id": INSTALLATION_ID, "profile": "../../root", "runtime_id": RUNTIME_ID},
            {"action": "purge", "installation_id": INSTALLATION_ID, "profile": "fintech-digest", "runtime_id": RUNTIME_ID},
        ):
            with self.subTest(payload=payload), self.assertRaises(urllib.error.HTTPError) as raised:
                self.post_to(self.lifecycle_url, payload)
            self.assertEqual(raised.exception.code, 400)
        self.assertEqual(len(self.fake.jobs), before)

    def test_personal_kind_at_company_target_is_rejected_as_workspace_mode_mismatch(self):
        before = len(self.fake.jobs)
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.post({
                "kind": "personal", "runtime_id": COMPANY_RUNTIME_ID, "provider": "profile_memory",
                "operation": "status", "request": {},
            })
        self.assertEqual(raised.exception.code, 403)
        self.assertEqual(json.loads(raised.exception.read())["error"], "workspace_mode_mismatch")
        self.assertEqual(len(self.fake.jobs), before)

    def test_company_kind_at_personal_target_is_rejected_as_workspace_mode_mismatch(self):
        before = len(self.fake.jobs)
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self.post({
                "kind": "company", "runtime_id": RUNTIME_ID, "provider": "profile_memory",
                "operation": "status", "request": {},
            })
        self.assertEqual(raised.exception.code, 403)
        self.assertEqual(json.loads(raised.exception.read())["error"], "workspace_mode_mismatch")
        self.assertEqual(len(self.fake.jobs), before)

    def test_company_kind_at_company_target_still_dispatches(self):
        with self.post({
            "kind": "company", "runtime_id": COMPANY_RUNTIME_ID, "provider": "profile_memory",
            "operation": "status", "request": {},
        }) as response:
            self.assertEqual(json.loads(response.read())["result"], {"connected": True, "company": True})
        self.assertEqual(self.fake.jobs[-1]["runtime_id"], COMPANY_RUNTIME_ID)

    def test_runtime_control_routes_an_allowlisted_pause_to_the_exact_runtime_profile(self):
        with self.post_to(self.lifecycle_url, {
            "action": "pause", "installation_id": INSTALLATION_ID,
            "profile": "fintech-digest", "runtime_id": RUNTIME_ID,
        }) as response:
            self.assertEqual(json.loads(response.read())["result"], {"status": "paused", "scheduled_work_blocked": True})
        self.assertEqual(self.fake.jobs[-1], {
            "action": "pause", "installation_id": INSTALLATION_ID,
            "profile": "fintech-digest", "runtime_id": RUNTIME_ID,
        })


class RuntimeReloadTests(unittest.TestCase):
    def test_targets_file_change_is_picked_up_without_process_restart(self):
        broker = importlib.import_module("connection_broker")
        saved = (broker._RUNTIME, broker._RUNTIME_STAMP)
        broker._RUNTIME = None
        broker._RUNTIME_STAMP = None
        try:
            with tempfile.TemporaryDirectory() as temp:
                target = Path(temp) / "targets.json"
                write_targets(target, (RUNTIME_ID,))
                with mock.patch.dict(os.environ, {"HERMES_RUNTIME_TARGETS_FILE": str(target)}):
                    first = broker.get_runtime()
                    self.assertEqual(first.runtime_ids, (RUNTIME_ID,))
                    self.assertIs(broker.get_runtime(), first)
                    write_targets(target, (RUNTIME_ID, NEW_RUNTIME_ID))
                    second = broker.get_runtime()
                    self.assertIsNot(second, first)
                    self.assertIn(NEW_RUNTIME_ID, second.runtime_ids)
                    self.assertIs(broker.get_runtime(), second)
        finally:
            broker._RUNTIME, broker._RUNTIME_STAMP = saved


if __name__ == "__main__":
    unittest.main()
