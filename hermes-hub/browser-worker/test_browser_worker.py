import re
import socket
import unittest
from pathlib import Path
from typing import Any

from browser_worker import BrowserWorker, Config, PolicyStore, AllowlistProxyHandler, domain_allowed, parse_iso


class DomainPolicyTests(unittest.TestCase):
    def test_proxy_basic_auth_decodes_session_and_token(self):
        self.assertEqual(AllowlistProxyHandler._credentials('Basic c2Vzc2lvbi10ZXN0OnRva2VuLXRlc3Q='), ('session-test', 'token-test'))

    def test_exact_domain(self):
        self.assertTrue(domain_allowed("notion.so", ["notion.so"]))
        self.assertFalse(domain_allowed("evil-notion.so", ["notion.so"]))

    def test_wildcard_excludes_bare_domain(self):
        self.assertTrue(domain_allowed("api.notion.so", ["*.notion.so"]))
        self.assertFalse(domain_allowed("notion.so", ["*.notion.so"]))

    def test_star_allows_every_domain(self):
        self.assertTrue(domain_allowed("anywhere.example", ["*"]))
        self.assertTrue(domain_allowed("evil.attacker.io", ["*"]))

    def test_token_is_bound_to_session(self):
        store = PolicyStore("x" * 32)
        token = store.register("session-a", ["example.com"])
        self.assertTrue(store.authorize("session-a", token, "example.com"))
        self.assertFalse(store.authorize("session-b", token, "example.com"))
        self.assertFalse(store.authorize("session-a", token, "outside.example"))

    def test_unregister_fails_closed(self):
        store = PolicyStore("x" * 32)
        token = store.register("session-a", ["example.com"])
        store.unregister("session-a")
        self.assertFalse(store.authorize("session-a", token, "example.com"))

    def test_policy_refresh_replaces_old_allowlist(self):
        store = PolicyStore("x" * 32)
        token = store.register("session-a", ["old.example"])
        store.register("session-a", ["new.example"])
        self.assertFalse(store.authorize("session-a", token, "old.example"))
        self.assertTrue(store.authorize("session-a", token, "new.example"))

    def test_unregister_closes_active_tunnel(self):
        store = PolicyStore("x" * 32)
        left, right = socket.socketpair()
        try:
            store.register("session-a", ["example.com"])
            store.attach("session-a", left)
            store.unregister("session-a")
            self.assertEqual(right.recv(1), b"")
        finally:
            left.close()
            right.close()


MIGRATIONS_DIR = (
    Path(__file__).resolve().parent.parent
    / "supabase"
    / "migrations"
)


def granted_update_columns() -> set[str]:
    """The execution-state columns the worker may PATCH, read from the LAST
    grant definition across migrations so this test and the grant can never
    drift apart (later migrations supersede earlier ones)."""
    columns: set[str] = set()
    for migration in sorted(MIGRATIONS_DIR.glob("*.sql")):
        sql = migration.read_text()
        for match in re.finditer(r"grant update \(([^)]*)\) on public\.browser_sessions", sql, re.S):
            columns = {column.strip() for column in match.group(1).split(",") if column.strip()}
    if not columns:
        raise AssertionError("grant update block not found in any migration")
    return columns


class RecordingWorker(BrowserWorker):
    """BrowserWorker with Supabase and Steel stubbed out; records every PATCH
    it would send to browser_sessions."""

    def __init__(self) -> None:
        config = Config(
            supabase_url="http://supabase.invalid",
            supabase_key="sb_secret_test",
            supabase_email=None,
            supabase_password=None,
            steel_url="http://steel.invalid",
            steel_cdp_url="http://steel-cdp.invalid:9223",
            proxy_url="http://proxy.invalid:8899",
            proxy_secret="x" * 32,
            public_view_base_url=None,
            poll_seconds=1.0,
            idle_timeout_seconds=600.0,
        )
        super().__init__(config, PolicyStore("x" * 32))
        self.session_patches: list[dict[str, Any]] = []
        self.action_patches: list[dict[str, Any]] = []
        self.action_rows: list[dict[str, Any]] = []
        self.session_rows: list[dict[str, Any]] = []
        self.policy_rows: list[dict[str, Any]] = [{"allowed_domains": ["example.com"], "enabled": True}]
        self.steel_response: dict[str, Any] = {"id": "steel-1", "debugUrl": "http://steel.invalid/v/1"}
        self.steel_fails = False
        self.provider_requests = []

    def rest(self, method, path, body=None, prefer=None):  # noqa: ANN001
        if method == "PATCH" and path.startswith("browser_sessions"):
            self.session_patches.append(body)
            return [dict(body or {}, id="claimed")]
        if method == "PATCH" and path.startswith("browser_actions"):
            self.action_patches.append(body)
            return [dict(body or {}, id="claimed")]
        if path.startswith("browser_actions"):
            return list(self.action_rows)
        if method == "GET" and path.startswith("browser_sessions?id=eq"):
            return list(self.session_rows)
        if path.startswith("agent_browser_policies"):
            return list(self.policy_rows)
        return []

    def request(self, method, url, body=None, *, supabase=False):  # noqa: ANN001
        self.provider_requests.append((method, url, body))
        if self.steel_fails:
            raise RuntimeError("steel unavailable")
        return dict(self.steel_response)


def make_session(**overrides: Any) -> dict[str, Any]:
    session = {
        "id": "11111111-1111-1111-1111-111111111111",
        "organization_id": "org-1",
        "owner_user_id": "user-1",
        "installation_id": "inst-1",
        "browser_profile_id": None,
        "approval_id": "appr-1",
        "provider_session_id": None,
        "execution_mode": "one_time",
        "requested_domain": "example.com",
        "desired_state": "running",
        "status": "queued",
        "expires_at": "2999-01-01T00:00:00+00:00",
        "last_action_at": None,
    }
    session.update(overrides)
    return session


class GrantParityTests(unittest.TestCase):
    """Every column the worker PATCHes on browser_sessions must be inside the
    column-level UPDATE grant. A single stray key makes PostgREST 403 the whole
    PATCH and takes the worker down (see 20260806170217's header)."""

    def collect_patches(self) -> list[dict[str, Any]]:
        worker = RecordingWorker()
        # Successful start: claim + running transition (provider fields).
        worker._start(make_session())
        # Failed start without a provider session: direct failure PATCH.
        worker.steel_fails = True
        worker._start(make_session())
        worker.steel_fails = False
        # Expired session and cancel/pause/takeover control transitions.
        worker._control(make_session(status="running", provider_session_id="steel-1", expires_at="2000-01-01T00:00:00+00:00"))
        worker._control(make_session(status="starting", provider_session_id=None))
        worker._control(make_session(status="running", provider_session_id="steel-1", desired_state="cancelled"))
        worker._control(make_session(status="running", provider_session_id="steel-1", desired_state="paused"))
        worker._control(make_session(status="paused", provider_session_id="steel-1", desired_state="takeover"))
        # Policy revoked mid-flight: failure release with error columns.
        worker.policy_rows = [{"allowed_domains": [], "enabled": False}]
        worker._control(make_session(status="running", provider_session_id="steel-1"))
        worker.policy_rows = [{"allowed_domains": ["example.com"], "enabled": True}]
        # Failure path when a provider session already exists.
        worker._fail(make_session(provider_session_id="steel-1"), "provider_start_failed", "boom")
        self.assertGreaterEqual(len(worker.session_patches), 8)
        return worker.session_patches

    def test_every_patch_stays_inside_the_column_grant(self):
        granted = granted_update_columns()
        for payload in self.collect_patches():
            self.assertLessEqual(
                set(payload), granted,
                f"worker PATCH writes ungranted columns: {sorted(set(payload) - granted)}",
            )

    def test_grant_does_not_include_intent_columns(self):
        granted = granted_update_columns()
        intent = {
            "requested_domain", "requested_action", "action_level", "approval_id",
            "execution_mode", "request_shared_live_view", "expires_at",
            "owner_user_id", "installation_id", "browser_profile_id",
            "organization_id", "desired_state", "id", "created_at",
        }
        self.assertFalse(granted & intent, f"intent columns granted: {sorted(granted & intent)}")

    def test_approval_queue_patches_stay_inside_the_column_grant(self):
        granted = granted_update_columns()

        class ApprovalWorker(RecordingWorker):
            def __init__(self, approval: dict[str, Any]) -> None:
                super().__init__()
                self.approval = approval

            def rest(self, method, path, body=None, prefer=None):  # noqa: ANN001
                if path.startswith("approvals"):
                    return [self.approval]
                if method == "GET" and "status=eq.awaiting_approval" in path:
                    return [make_session(status="awaiting_approval")]
                return super().rest(method, path, body, prefer)

        for approval in (
            {"status": "approved", "expires_at": "2999-01-01T00:00:00+00:00"},
            {"status": "denied", "expires_at": "2999-01-01T00:00:00+00:00"},
            {"status": "pending", "expires_at": "2000-01-01T00:00:00+00:00"},
        ):
            worker = ApprovalWorker(approval)
            worker._process_approval_queue()
            self.assertTrue(worker.session_patches)
            for payload in worker.session_patches:
                self.assertLessEqual(set(payload), granted)


def make_action(**overrides: Any) -> dict[str, Any]:
    action = {
        "id": "22222222-2222-2222-2222-222222222222",
        "organization_id": "org-1",
        "browser_session_id": "11111111-1111-1111-1111-111111111111",
        "owner_user_id": "user-1",
        "installation_id": "inst-1",
        "action": "navigate",
        "args": {"url": "https://example.com/page"},
        "status": "pending",
        "result": {},
        "error_code": None,
        "error_message": None,
    }
    action.update(overrides)
    return action


class ActionQueueTests(unittest.TestCase):
    def test_temporary_sessions_and_persistent_profiles_use_separate_directories(self):
        worker = RecordingWorker()
        worker._start(make_session())
        worker._start(make_session(id='77777777-7777-4777-8777-777777777777'))
        worker._start(make_session(execution_mode='persistent_profile', browser_profile_id='88888888-8888-4888-8888-888888888888'))
        payloads = [payload for method, url, payload in worker.provider_requests if method == 'POST' and url.endswith('/v1/sessions')]
        self.assertEqual(payloads[0].get('userDataDir'), '/tmp/hermes-browser-sessions/11111111-1111-1111-1111-111111111111')
        self.assertNotEqual(payloads[0]['userDataDir'], payloads[1]['userDataDir'])
        self.assertEqual(payloads[2]['userDataDir'], '/data/profiles/88888888-8888-4888-8888-888888888888')
        self.assertTrue(payloads[2]['persist'])

    def test_pending_takeover_and_cancel_block_dispatch_before_status_sync(self):
        for desired in ('takeover', 'paused', 'cancelled'):
            worker = RecordingWorker()
            worker.session_rows = [make_session(status='running', desired_state=desired)]
            calls = []
            worker._dispatch = lambda *_: calls.append(True) or {}
            worker._execute_action(make_action())
            self.assertEqual(calls, [])
            self.assertEqual(worker.action_patches[-1]['error_code'], 'session_not_running')

    def test_session_owner_mismatch_and_expiry_block_dispatch(self):
        for overrides in ({'owner_user_id': 'other'}, {'installation_id': 'other'}, {'expires_at': '2000-01-01T00:00:00+00:00'}):
            worker = RecordingWorker()
            worker.session_rows = [make_session(status='running', **overrides)]
            calls = []
            worker._dispatch = lambda *_: calls.append(True) or {}
            worker._execute_action(make_action())
            self.assertEqual(calls, [])
            self.assertEqual(worker.action_patches[-1]['status'], 'failed')

    def test_running_session_dispatches_and_patches_results(self):
        worker = RecordingWorker()
        worker.session_rows = [make_session(status="running", provider_session_id="steel-1")]
        worker.action_rows = [make_action()]
        dispatched: list[dict[str, Any]] = []

        def fake_dispatch(session, action):  # noqa: ANN001
            dispatched.append(action)
            return {"url": "https://example.com/page", "title": "Example"}

        worker._dispatch = fake_dispatch  # type: ignore[method-assign]
        worker._execute_actions()
        self.assertEqual(len(dispatched), 1)
        success = worker.action_patches[-1]
        self.assertEqual(success["status"], "succeeded")
        self.assertEqual(success["result"]["title"], "Example")
        self.assertIn("last_action_at", worker.session_patches[-1])

    def test_non_running_session_fails_the_action(self):
        worker = RecordingWorker()
        worker.session_rows = [make_session(status="paused", provider_session_id="steel-1")]
        worker.action_rows = [make_action()]
        worker._execute_actions()
        self.assertEqual(worker.action_patches[-1]["status"], "failed")
        self.assertEqual(worker.action_patches[-1]["error_code"], "session_not_running")

    def test_dispatch_error_is_sanitized_into_action_failure(self):
        worker = RecordingWorker()
        worker.session_rows = [make_session(status="running", provider_session_id="steel-1")]
        worker.action_rows = [make_action()]

        def boom(session, action):  # noqa: ANN001
            raise RuntimeError("secret credential leaked")

        worker._dispatch = boom  # type: ignore[method-assign]
        worker._execute_actions()
        self.assertEqual(worker.action_patches[-1]["status"], "failed")
        self.assertEqual(worker.action_patches[-1]["error_code"], "execution_failed")

    def test_claim_race_skips_action(self):
        worker = RecordingWorker()
        worker.action_rows = [make_action()]
        worker.rest = lambda method, path, body=None, prefer=None: []  # type: ignore[method-assign]
        worker._execute_actions()
        self.assertEqual(worker.action_patches, [])

    def test_idle_timeout_releases_running_session(self):
        worker = RecordingWorker()
        session = make_session(status="running", provider_session_id="steel-1")
        session["last_action_at"] = "2000-01-01T00:00:00+00:00"
        worker._control(session)
        self.assertEqual(worker.session_patches[-1]["status"], "completed")

    def test_recent_action_keeps_session_alive(self):
        worker = RecordingWorker()
        session = make_session(status="running", provider_session_id="steel-1")
        session["last_action_at"] = "2999-01-01T00:00:00+00:00"
        worker._control(session)
        self.assertFalse(any(patch.get("status") == "completed" for patch in worker.session_patches))

    def test_parse_iso_handles_zulu_and_garbage(self):
        self.assertIsNotNone(parse_iso("2026-08-07T12:00:00+00:00"))
        self.assertIsNotNone(parse_iso("2026-08-07T12:00:00Z"))
        self.assertIsNone(parse_iso("not-a-date"))
        self.assertIsNone(parse_iso(None))


if __name__ == "__main__":
    unittest.main()
