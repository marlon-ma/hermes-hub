import unittest
from pathlib import Path
from typing import Any

from local_chrome_runner import Config, LocalChromeRunner, ActionError


def make_config() -> Config:
    return Config(
        supabase_url="http://supabase.invalid",
        supabase_key="sb_secret_test",
        supabase_email=None,
        supabase_password=None,
        poll_seconds=1.0,
        idle_timeout_seconds=600.0,
        chrome_path=Path("/nonexistent/Google Chrome"),
        chrome_debug_port=9222,
        chrome_user_data_dir=Path("/tmp/hermes-test-chrome-mirror"),
        chrome_profile="Default",
        owner_user_id=None,
    )


def make_session(**overrides: Any) -> dict[str, Any]:
    session = {
        "id": "11111111-1111-1111-1111-111111111111",
        "organization_id": "org-1",
        "owner_user_id": "user-1",
        "installation_id": "inst-1",
        "requested_domain": "example.com",
        "provider": "agent_browser",
        "desired_state": "running",
        "status": "queued",
        "expires_at": "2999-01-01T00:00:00+00:00",
        "last_action_at": None,
    }
    session.update(overrides)
    return session


def make_action(**overrides: Any) -> dict[str, Any]:
    action = {
        "id": "22222222-2222-2222-2222-222222222222",
        "browser_session_id": "11111111-1111-1111-1111-111111111111",
        "organization_id": "org-1",
        "owner_user_id": "user-1",
        "installation_id": "inst-1",
        "provider": "agent_browser",
        "action": "navigate",
        "args": {"url": "https://example.com"},
        "status": "pending",
    }
    action.update(overrides)
    return action


class RecordingRunner(LocalChromeRunner):
    def __init__(self) -> None:
        super().__init__(make_config())
        self.calls: list[tuple[str, str, Any]] = []
        self.session_rows: list[dict[str, Any]] = []
        self.action_rows: list[dict[str, Any]] = []
        self.patches: list[dict[str, Any]] = []
        self.events: list[dict[str, Any]] = []

    def rest(self, method, path, body=None, prefer=None):  # noqa: ANN001
        self.calls.append((method, path, body))
        if method == "GET" and "browser_sessions" in path and "status=eq.queued" in path:
            return list(self.session_rows)
        if method == "GET" and "browser_actions" in path:
            return list(self.action_rows)
        if method == "GET" and "browser_sessions?id=eq" in path:
            return list(self.session_rows)
        if method == "PATCH" and "browser_sessions" in path:
            self.patches.append(body or {})
            return [dict(body or {}, id="claimed")]
        if method == "PATCH" and "browser_actions" in path:
            self.patches.append(body or {})
            return [dict(body or {}, id="claimed")]
        if method == "POST" and "browser_session_events" in path:
            self.events.append(body or {})
        return []


class RunnerTests(unittest.TestCase):
    def test_takeover_intent_blocks_action_before_control_tick(self):
        runner = RecordingRunner()
        runner.session_rows = [make_session(status='running', desired_state='takeover')]
        calls = []
        runner._dispatch = lambda *_: calls.append(True) or {}
        runner._execute_action(make_action())
        self.assertEqual(calls, [])
        self.assertEqual(runner.patches[-1]['error_code'], 'session_not_running')

    def test_pause_resume_updates_local_session_status(self):
        runner = RecordingRunner()
        runner._control(make_session(status='running', desired_state='paused'))
        self.assertEqual(runner.patches[-1]['status'], 'paused')
        runner._control(make_session(status='paused', desired_state='running'))
        self.assertEqual(runner.patches[-1]['status'], 'running')

    def test_owner_filter_scopes_queries_when_configured(self) -> None:
        runner = RecordingRunner()
        runner.config = make_config().__class__(
            supabase_url=runner.config.supabase_url,
            supabase_key=runner.config.supabase_key,
            supabase_email=runner.config.supabase_email,
            supabase_password=runner.config.supabase_password,
            poll_seconds=runner.config.poll_seconds,
            idle_timeout_seconds=runner.config.idle_timeout_seconds,
            chrome_path=runner.config.chrome_path,
            chrome_debug_port=runner.config.chrome_debug_port,
            chrome_user_data_dir=runner.config.chrome_user_data_dir,
            chrome_profile=runner.config.chrome_profile,
            owner_user_id="user-abc",
        )
        runner.session_rows = [make_session()]
        runner.ensure_chrome = lambda: None  # type: ignore[method-assign]
        runner._start_queued()
        queued_query = [path for method, path, _ in runner.calls if "status=eq.queued" in path]
        self.assertIn("owner_user_id=eq.user-abc", queued_query[0])

    def test_owner_filter_omitted_when_not_configured(self) -> None:
        runner = RecordingRunner()
        runner.session_rows = [make_session()]
        runner.ensure_chrome = lambda: None  # type: ignore[method-assign]
        runner._start_queued()
        queued_query = [path for method, path, _ in runner.calls if "status=eq.queued" in path]
        self.assertNotIn("owner_user_id", queued_query[0])

    def test_queued_query_targets_agent_browser_only(self) -> None:
        runner = RecordingRunner()
        runner.session_rows = [make_session()]
        runner.ensure_chrome = lambda: None  # type: ignore[method-assign]
        runner._start_queued()
        queued_query = [path for method, path, _ in runner.calls if "status=eq.queued" in path]
        self.assertTrue(queued_query)
        self.assertIn("provider=eq.agent_browser", queued_query[0])
        self.assertEqual(runner.patches[-1]["status"], "running")

    def test_actions_query_targets_agent_browser_only(self) -> None:
        runner = RecordingRunner()
        runner.action_rows = [make_action()]
        runner.session_rows = [make_session(status="running")]
        runner._dispatch = lambda session, action: {"url": "https://example.com", "title": "Example"}  # type: ignore[method-assign]
        runner._execute_actions()
        action_query = [path for method, path, _ in runner.calls if "browser_actions" in path and "status=eq.pending" in path]
        self.assertTrue(action_query)
        self.assertIn("provider=eq.agent_browser", action_query[0])
        self.assertIn("succeeded", [patch.get("status") for patch in runner.patches])

    def test_non_running_session_fails_the_action(self) -> None:
        runner = RecordingRunner()
        runner.action_rows = [make_action()]
        runner.session_rows = [make_session(status="paused")]
        runner._execute_actions()
        self.assertEqual(runner.patches[-1]["status"], "failed")
        self.assertEqual(runner.patches[-1]["error_code"], "session_not_running")

    def test_dispatch_navigate_and_extract(self) -> None:
        runner = RecordingRunner()

        class FakePage:
            def __init__(self) -> None:
                self.url = "https://example.com/"
                self.title_text = "Example Domain"
                self.body = "<h1>Example Domain</h1>"

            def goto(self, url, **kwargs):  # noqa: ANN001
                self.url = url

            def title(self) -> str:
                return self.title_text

            def text_content(self, selector):  # noqa: ANN001
                return "Example Domain"

            def locator(self, selector):
                return self

            def inner_text(self, **kwargs):  # noqa: ANN001
                return "Example Domain"

            def is_closed(self) -> bool:
                return False

            def close(self) -> None:
                return None

        runner._page_for = lambda session: FakePage()  # type: ignore[method-assign]
        session = make_session(status="running")
        runner.session_rows = [session]
        navigate = runner._dispatch(session, make_action(action="navigate", args={"url": "https://example.com/"}))
        self.assertEqual(navigate["title"], "Example Domain")
        extract = runner._dispatch(session, make_action(action="extract", args={"selector": "h1"}))
        self.assertEqual(extract["text"], "Example Domain")

    def test_unsupported_action_raises(self) -> None:
        runner = RecordingRunner()

        class FakePage:
            def is_closed(self) -> bool:
                return False

        runner._page_for = lambda session: FakePage()  # type: ignore[method-assign]
        runner.session_rows = [make_session(status="running")]
        with self.assertRaises(ActionError):
            runner._dispatch(make_session(status="running"), make_action(action="rm-rf"))


class LocalConnectionContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from test_browser_connection import BrowserConnectionTests
        BrowserConnectionTests.setUpClass.__func__(cls)

    @classmethod
    def tearDownClass(cls):
        from test_browser_connection import BrowserConnectionTests
        BrowserConnectionTests.tearDownClass.__func__(cls)

    def setUp(self):
        from dataclasses import replace
        self.runner=RecordingRunner()
        self.runner.config=replace(self.runner.config,chrome_debug_port=self.port)
        self.session=make_session(status="running")
        self.runner.session_rows=[self.session]

    def tearDown(self):
        for session_id in set(self.runner._pages) | set(self.runner._session_keys) | {self.session["id"]}:
            self.runner._close_page(session_id)

    def test_two_sessions_share_one_driver_and_closing_one_keeps_other(self):
        first=self.runner._page_for(self.session)
        other=dict(self.session,id="other-session")
        second=self.runner._page_for(other)
        first.goto("data:text/html,<h1>first</h1>")
        second.goto("data:text/html,<h1>second</h1>")
        self.runner._close_page(self.session["id"])
        self.assertEqual(second.locator("h1").inner_text(),"second")
        self.assertIs(self.runner._page_for(other),second)

    def test_reconnect_reattaches_original_tabs_for_both_sessions(self):
        first=self.runner._page_for(self.session)
        other=dict(self.session,id="other-session")
        second=self.runner._page_for(other)
        targets=dict(self.runner._page_targets)
        self.runner._browser.close()
        reconnected=self.runner._page_for(self.session)
        second_reconnected=self.runner._page_for(other)
        self.assertEqual(self.runner._target_id(reconnected.context,reconnected),targets[self.session["id"]])
        self.assertEqual(self.runner._target_id(second_reconnected.context,second_reconnected),targets[other["id"]])

    def test_releasing_unreattached_session_after_reconnect_closes_its_original_tab(self):
        self.runner._page_for(self.session)
        other=dict(self.session,id="other-session")
        self.runner._page_for(other)
        target=self.runner._page_targets[other["id"]]
        self.runner._browser.close()
        page=self.runner._page_for(self.session)
        self.runner._close_page(other["id"])
        remaining=[self.runner._target_id(page.context,p) for p in page.context.pages]
        self.assertNotIn(target,remaining)

    def test_closed_original_tab_fails_without_creating_replacement(self):
        page=self.runner._page_for(self.session)
        before=len(page.context.pages)
        page.close()
        with self.assertRaises(ActionError) as raised:
            self.runner._page_for(self.session)
        self.assertEqual(raised.exception.code,"session_page_unavailable")
        self.assertEqual(len(page.context.pages),before-1)

    def test_takeover_during_connect_blocks_actual_click(self):
        page=self.runner._page_for(self.session)
        page.goto("data:text/html,<button onclick='window.clicked=true'>Submit</button>")
        self.runner.session_rows=[dict(self.session,desired_state="takeover")]
        with self.assertRaises(ActionError) as raised:
            self.runner._dispatch(self.session,make_action(action="click",args={"selector":"button"}))
        self.assertEqual(raised.exception.code,"session_not_running")
        self.assertFalse(page.evaluate("Boolean(window.clicked)"))

    def test_cache_cannot_bind_original_tab_to_changed_owner(self):
        self.runner._page_for(self.session)
        with self.assertRaises(ActionError) as raised:
            self.runner._page_for(dict(self.session,owner_user_id="other-owner"))
        self.assertEqual(raised.exception.code,"session_owner_mismatch")

    def test_identity_change_during_connect_blocks_actual_click(self):
        page=self.runner._page_for(self.session)
        page.goto("data:text/html,<button onclick='window.clicked=true'>Submit</button>")
        self.runner.session_rows=[dict(self.session,installation_id="other-installation")]
        with self.assertRaises(ActionError) as raised:
            self.runner._dispatch(self.session,make_action(action="click",args={"selector":"button"}))
        self.assertEqual(raised.exception.code,"session_owner_mismatch")



if __name__ == "__main__":
    unittest.main()
