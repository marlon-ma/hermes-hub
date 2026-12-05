from __future__ import annotations

import base64
import json
import io
import importlib.util
import urllib.error
import unittest
from unittest import mock

from test_agent_registry_mcp import REGISTRY, FakeSession, RUNTIME_ID, SESSION_ID, ACTION_ID

INSTALLATION = "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"


class BrowserIdentityContractTests(unittest.TestCase):
    def test_even_an_explicit_slug_cannot_replace_authenticated_context(self):
        session = FakeSession()
        broker = REGISTRY.BrowserBroker(session, RUNTIME_ID)
        with self.assertRaises(REGISTRY.RegistryError) as error:
            broker.request_session(domain="example.com", action="search", action_level=2, agent_slug="support")
        self.assertEqual(error.exception.code, "missing_agent_context")
        self.assertEqual(session.calls, [])

    def test_first_request_uses_bound_profile_without_model_identity(self):
        self.assertIn("profile_provider", __import__("inspect").signature(REGISTRY.BrowserBroker).parameters)
        session = FakeSession({"browser_installation_for_profile": INSTALLATION, "request_browser_session_for_runtime": SESSION_ID})
        broker = REGISTRY.BrowserBroker(session, RUNTIME_ID, profile_provider=lambda: "support-triage")
        result = broker.request_session(domain="example.com", action="search", action_level=2)
        self.assertEqual(result["session_id"], SESSION_ID)
        self.assertEqual(session.calls[0][1]["target_profile"], "support-triage")
        self.assertEqual(session.calls[1][1]["target_installation_id"], INSTALLATION)
        self.assertFalse(session.calls[1][1]["target_request_shared_live_view"])

    def test_explicit_installation_cannot_override_the_profile(self):
        self.assertIn("profile_provider", __import__("inspect").signature(REGISTRY.BrowserBroker).parameters)
        session = FakeSession({"browser_installation_for_profile": INSTALLATION})
        broker = REGISTRY.BrowserBroker(session, RUNTIME_ID, profile_provider=lambda: "support-triage")
        with self.assertRaises(REGISTRY.RegistryError) as error:
            broker.request_session(domain="example.com", action="search", action_level=2, installation_id=SESSION_ID)
        self.assertEqual(error.exception.code, "agent_context_mismatch")
        self.assertNotIn("request_browser_session_for_runtime", [name for name, _ in session.calls])

    def test_recovery_reads_same_action_without_enqueuing(self):
        self.assertTrue(hasattr(REGISTRY.BrowserBroker, "action_result"), "A pending action needs a read-only recovery tool")
        session = FakeSession({"browser_action_result_for_profile": {"id": ACTION_ID, "status": "succeeded", "result": {"ok": True}}})
        broker = REGISTRY.BrowserBroker(session, RUNTIME_ID, profile_provider=lambda: "support-triage")
        result = broker.action_result(session_id=SESSION_ID, action_id=ACTION_ID)
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual([name for name, _ in session.calls], ["browser_action_result_for_profile"])
        self.assertEqual(session.calls[0][1]["target_profile"], "support-triage")

    def test_poll_sleep_does_not_exceed_remaining_wait_budget(self):
        now=[0.0]; sleeps=[]
        session=FakeSession({"browser_installation_for_profile":INSTALLATION,"request_browser_action":ACTION_ID,"browser_action_result_for_profile":{"status":"running"}})
        broker=REGISTRY.BrowserBroker(session,RUNTIME_ID,profile_provider=lambda:"support")
        def sleep(seconds):
            sleeps.append(seconds); now[0]+=seconds
        with mock.patch.object(REGISTRY.time,"monotonic",side_effect=lambda:now[0]),mock.patch.object(REGISTRY.time,"sleep",side_effect=sleep):
            result=broker.execute(session_id=SESSION_ID,action="observe",poll_timeout=0.1)
        self.assertEqual(result["status"],"pending")
        self.assertEqual(result["session_id"],SESSION_ID)
        self.assertLessEqual(sum(sleeps),0.1)
        self.assertEqual([name for name,_ in session.calls].count("request_browser_action"),1)

    def test_upload_uses_the_existing_database_upload_size_budget(self):
        session=FakeSession({"browser_installation_for_profile":INSTALLATION,"request_browser_action":ACTION_ID})
        broker=REGISTRY.BrowserBroker(session,RUNTIME_ID,profile_provider=lambda:"support")
        result=broker.execute(session_id=SESSION_ID,action="upload",args={"selector":"input[type=file]","filename":"resume.txt","content_base64":"a"*20000},poll_timeout=0)
        self.assertEqual(result["status"],"pending")

    def test_result_transport_failure_keeps_queued_action_recoverable(self):
        session=FakeSession({"browser_installation_for_profile":INSTALLATION,"request_browser_action":ACTION_ID})
        broker=REGISTRY.BrowserBroker(session,RUNTIME_ID,profile_provider=lambda:"support")
        for error in (REGISTRY.RegistryError('supabase_error','temporarily unavailable'),
                      REGISTRY.RegistryError('supabase_unreachable','temporarily unavailable')):
            with self.subTest(code=error.code),mock.patch.object(broker,'action_result',side_effect=error):
                result=broker.execute(session_id=SESSION_ID,action='click',args={'selector':'button'})
                self.assertEqual(result['status'],'pending')
                self.assertEqual(result['session_id'],SESSION_ID)
                self.assertEqual(result['action_id'],ACTION_ID)
                self.assertIn('browser_action_result',result['message'])
                self.assertIn('Do not execute',result['message'])
        session.responses['browser_action_result_for_profile']={'id':ACTION_ID,'status':'succeeded','result':{'ok':True}}
        self.assertEqual(broker.action_result(session_id=SESSION_ID,action_id=ACTION_ID)['status'],'succeeded')
        self.assertEqual([name for name,_ in session.calls].count('request_browser_action'),2)



class BrowserErrorContractTests(unittest.TestCase):
    def test_database_context_failures_keep_actionable_codes(self):
        for code in ("agent_not_found", "agent_context_ambiguous", "agent_context_mismatch"):
            session = REGISTRY.SupabaseSession.__new__(REGISTRY.SupabaseSession)
            error = urllib.error.HTTPError("https://example.com", 403, "Forbidden", {}, io.BytesIO(json.dumps({"message": code}).encode()))
            with mock.patch.object(REGISTRY.urllib.request, "urlopen", side_effect=error):
                with self.assertRaises(REGISTRY.RegistryError) as raised:
                    session._request("https://example.com",method="POST",headers={},payload={})
            self.assertEqual(raised.exception.code, code)



@unittest.skipUnless(importlib.util.find_spec("mcp"), "Install requirements-browser-tests.txt for native MCP content tests")
class ScreenshotResultContractTests(unittest.TestCase):
    def test_screenshot_is_mcp_image_and_compact_text_not_base64_text(self):
        self.assertTrue(hasattr(REGISTRY, "render_browser_result"), "Screenshot needs a native MCP renderer")
        encoded = base64.b64encode(b"\xff\xd8\xff" + b"x" * 5000).decode()
        raw = json.dumps({"ok": True, "result": {"id": ACTION_ID, "action": "screenshot", "status": "succeeded", "result": {
            "screenshot_base64": encoded, "format": "jpeg", "bytes": 5003, "url": "https://example.com", "page_id": "page-1"}}})
        result = REGISTRY.render_browser_result(raw)
        self.assertEqual([item.type for item in result.content], ["text", "image"])
        self.assertEqual(result.content[1].data, encoded)
        self.assertEqual(result.content[1].model_dump(by_alias=True)["mimeType"], "image/jpeg")
        self.assertLess(len(result.content[0].text), 2048)
        self.assertNotIn(encoded, result.content[0].text)
        self.assertIsNone(result.model_dump(by_alias=True).get("structuredContent"))

    def test_non_image_and_pending_preserve_existing_text_contract(self):
        self.assertTrue(hasattr(REGISTRY, "render_browser_result"))
        for raw in ('{"ok":true,"result":{"status":"pending"}}', '{"ok":false,"error":"denied"}'):
            self.assertEqual(REGISTRY.render_browser_result(raw), raw)

    def test_corrupt_screenshot_fails_without_leaking_payload(self):
        self.assertTrue(hasattr(REGISTRY, "render_browser_result"))
        raw = json.dumps({"ok": True, "result": {"status": "succeeded", "result": {"screenshot_base64": "not base64!!!", "format": "jpeg"}}})
        result = REGISTRY.render_browser_result(raw)
        self.assertEqual(json.loads(result)["error"], "invalid_screenshot")
        self.assertNotIn("not base64", result)


if __name__ == "__main__":
    unittest.main()
