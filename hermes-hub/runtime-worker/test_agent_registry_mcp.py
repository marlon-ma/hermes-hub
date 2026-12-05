from __future__ import annotations

import importlib.util
import pathlib
import time
import unittest
import urllib.error
from unittest import mock
from typing import Any


PATH = pathlib.Path(__file__).with_name("agent_registry_mcp.py")
SPEC = importlib.util.spec_from_file_location("agent_registry_mcp_test", PATH)
assert SPEC and SPEC.loader
REGISTRY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REGISTRY)

RUNTIME_ID = "11111111-2222-4333-8444-555555555555"
OTHER_RUNTIME_ID = "99999999-8888-4777-8666-555555555555"


class FakeSession:
    """Records RPC calls instead of reaching Supabase."""

    def __init__(self, responses: dict[str, Any] | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.responses = responses or {}

    def rpc(self, name: str, payload: dict[str, Any]) -> Any:
        self.calls.append((name, payload))
        if name in self.responses:
            return self.responses[name]
        return {"agent_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "status": "active"}


def make_registry(responses: dict[str, Any] | None = None) -> tuple[Any, FakeSession]:
    session = FakeSession(responses)
    registry = REGISTRY.AgentRegistry(session, RUNTIME_ID, "https://hub.example")
    return registry, session


VALID = {
    "name": "Fintech Digest",
    "description": "Daily fintech reading from X and Reddit.",
    "instructions": "Every morning, collect fintech posts and summarise them with links.",
    "slug": "fintech-digest",
    "skill_path": "/opt/data/skills/agents/fintech-digest/SKILL.md",
    "toolsets": ["web", "x_search", "cronjob"],
}


class ScopeTests(unittest.TestCase):
    def test_runtime_id_comes_from_the_process_not_the_caller(self) -> None:
        registry, session = make_registry()
        registry.register(**VALID)
        _, payload = session.calls[0]
        self.assertEqual(payload["target_runtime_id"], RUNTIME_ID)

    def test_register_has_no_runtime_argument_to_override(self) -> None:
        registry, _ = make_registry()
        with self.assertRaises(TypeError):
            registry.register(target_runtime_id=OTHER_RUNTIME_ID, **VALID)

    def test_a_non_uuid_runtime_scope_is_refused_at_construction(self) -> None:
        with self.assertRaises(RuntimeError):
            REGISTRY.AgentRegistry(FakeSession(), "not-a-uuid")


class DescriptionMetadataTests(unittest.TestCase):
    AGENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

    def test_agent_description_uses_only_the_metadata_rpc_in_the_pinned_runtime(self) -> None:
        saved = {"agent_id": self.AGENT_ID, "description": "A clearer purpose."}
        registry, session = make_registry({"set_runtime_agent_description": saved})
        result = registry.update_agent_description(agent_id=self.AGENT_ID, description="  A clearer purpose.  ")
        self.assertEqual(session.calls, [("set_runtime_agent_description", {
            "target_runtime_id": RUNTIME_ID, "target_definition_id": self.AGENT_ID,
            "target_description": "A clearer purpose.",
        })])
        self.assertEqual(result, {**saved, "projection_status": "pending", "hub_url": f"https://hub.example/agents/{self.AGENT_ID}"})

    def test_routine_description_does_not_send_a_scheduler_mutation(self) -> None:
        saved = {"routine_id": "daily-digest", "name": "Digest", "description": ""}
        registry, session = make_registry({"set_runtime_routine_description": saved})
        self.assertEqual(registry.update_routine_description(routine_id="daily-digest", description="   "), saved)
        self.assertEqual(session.calls, [("set_runtime_routine_description", {
            "target_runtime_id": RUNTIME_ID, "target_routine_id": "daily-digest", "target_description": "",
        })])

    def test_routines_list_reads_persisted_metadata_in_the_pinned_runtime(self) -> None:
        rows = [{"routine_id": "daily-digest", "name": "Digest", "description": "Recently edited"}]
        registry, session = make_registry({"list_runtime_routines": rows})
        self.assertEqual(registry.list_routines(), rows)
        session.responses["list_runtime_routines"] = [{**rows[0], "description": "Edited again"}]
        self.assertEqual(registry.list_routines()[0]["description"], "Edited again")
        self.assertEqual(session.calls, [("list_runtime_routines", {"target_runtime_id": RUNTIME_ID})] * 2)

    def test_description_validation_prevents_network_calls(self) -> None:
        for value in [None, 7, [], {}, "x" * 601]:
            for method, identity in [("update_agent_description", {"agent_id": self.AGENT_ID}),
                                     ("update_routine_description", {"routine_id": "daily-digest"})]:
                with self.subTest(value=value, method=method):
                    registry, session = make_registry()
                    with self.assertRaises(REGISTRY.RegistryError) as raised:
                        getattr(registry, method)(**identity, description=value)
                    self.assertEqual(raised.exception.code, "invalid_argument")
                    self.assertEqual(session.calls, [])

    def test_metadata_methods_reject_runtime_overrides_and_invalid_identifiers(self) -> None:
        registry, session = make_registry()
        for method, identity in [("update_agent_description", {"agent_id": self.AGENT_ID}),
                                 ("update_routine_description", {"routine_id": "daily-digest"})]:
            with self.subTest(method=method), self.assertRaises(TypeError):
                getattr(registry, method)(**identity, description="Text", target_runtime_id=OTHER_RUNTIME_ID)
        for value in ["", "not-an-id", "x" * 36]:
            with self.subTest(agent_id=value), self.assertRaises(REGISTRY.RegistryError):
                registry.update_agent_description(agent_id=value, description="Text")
        for value in [None, "", " " * 3, "x" * 201]:
            with self.subTest(routine_id=value), self.assertRaises(REGISTRY.RegistryError):
                registry.update_routine_description(routine_id=value, description="Text")
        self.assertEqual(session.calls, [])

    def test_malformed_or_unconfirmed_metadata_writes_are_not_reported_as_success(self) -> None:
        for value in [None, [], {}, {"agent_id": self.AGENT_ID}, {"agent_id": OTHER_RUNTIME_ID, "description": "Text"}]:
            with self.subTest(result=value):
                registry, _ = make_registry({"set_runtime_agent_description": value})
                with self.assertRaises(REGISTRY.RegistryError):
                    registry.update_agent_description(agent_id=self.AGENT_ID, description="Text")
        for value in [None, [], {}, {"routine_id": "daily-digest"}, {"routine_id": "another", "description": "Text"}]:
            with self.subTest(result=value):
                registry, _ = make_registry({"set_runtime_routine_description": value})
                with self.assertRaises(REGISTRY.RegistryError):
                    registry.update_routine_description(routine_id="daily-digest", description="Text")
        registry, _ = make_registry({"list_runtime_routines": {"error": "unavailable"}})
        with self.assertRaises(REGISTRY.RegistryError):
            registry.list_routines()

    def test_permission_failure_stays_a_failure_without_registration_fallback(self) -> None:
        registry, session = make_registry()
        with mock.patch.object(session, "rpc", side_effect=REGISTRY.RegistryError("not_allowed", "Not allowed.")) as rpc:
            with self.assertRaises(REGISTRY.RegistryError):
                registry.update_agent_description(agent_id=self.AGENT_ID, description="Text")
            self.assertEqual(rpc.call_count, 1)
            self.assertEqual(rpc.call_args.args[0], "set_runtime_agent_description")


class ManifestTests(unittest.TestCase):
    def test_manifest_carries_the_skill_path_toolsets_and_schedule(self) -> None:
        registry, session = make_registry()
        registry.register(**VALID, cron={"expression": "0 9 * * *", "timezone": "Europe/Berlin"})
        manifest = session.calls[0][1]["target_manifest"]
        self.assertEqual(manifest["schema_version"], 1)
        self.assertEqual(manifest["skill_path"], VALID["skill_path"])
        self.assertEqual(manifest["toolsets"], ["web", "x_search", "cronjob"])
        self.assertEqual(manifest["cron"], {"expression": "0 9 * * *", "timezone": "Europe/Berlin"})

    def test_on_demand_agents_register_without_a_schedule(self) -> None:
        registry, session = make_registry()
        registry.register(**VALID)
        self.assertIsNone(session.calls[0][1]["target_manifest"]["cron"])

    def test_profile_skill_registration_binds_the_installation_to_its_profile(self) -> None:
        registry, session = make_registry()
        profile_skill = "/opt/data/profiles/fintech-digest/skills/fintech-digest/SKILL.md"
        registry.register(**{**VALID, "skill_path": profile_skill})
        self.assertEqual(session.calls[0][1]["target_profile"], "fintech-digest")

    def test_legacy_shared_skill_registration_stays_on_default_profile(self) -> None:
        registry, session = make_registry()
        registry.register(**VALID)
        self.assertEqual(session.calls[0][1]["target_profile"], "default")

    def test_profile_skill_must_belong_to_the_agent_slug(self) -> None:
        registry, _ = make_registry()
        with self.assertRaises(REGISTRY.RegistryError) as raised:
            registry.register(**{**VALID, "skill_path": "/opt/data/profiles/other/skills/fintech-digest/SKILL.md"})
        self.assertEqual(raised.exception.code, "invalid_argument")

    def test_hub_url_is_returned_so_hermes_can_link_the_agent(self) -> None:
        registry, _ = make_registry()
        result = registry.register(**VALID)
        self.assertEqual(result["hub_url"], "https://hub.example/agents/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")


class ValidationTests(unittest.TestCase):
    def test_skill_path_must_stay_inside_the_runtime_skills_tree(self) -> None:
        for bad in (
            "/etc/passwd",
            "/opt/data/../../etc/passwd",
            "/opt/data/skills/../secrets/SKILL.md",
            "relative/SKILL.md",
            # A profile path still has to name a profile.
            "/opt/data/profiles/SKILL.md",
            "/opt/data/profiles/../skills/SKILL.md",
        ):
            with self.subTest(path=bad), self.assertRaises(REGISTRY.RegistryError) as raised:
                REGISTRY.normalize_skill_path(bad)
            self.assertEqual(raised.exception.code, "invalid_argument")

    def test_a_profiles_own_skill_tree_is_accepted(self) -> None:
        # Agents built after the profile change write inside their own profile.
        path = "/opt/data/profiles/fintech-digest/skills/fintech-digest/SKILL.md"
        self.assertEqual(REGISTRY.normalize_skill_path(path), path)

    def test_the_legacy_shared_skills_tree_still_registers(self) -> None:
        # Agents built before profiles must keep re-publishing.
        path = "/opt/data/skills/agents/fintech-digest/SKILL.md"
        self.assertEqual(REGISTRY.normalize_skill_path(path), path)


class SkillPathSqlParityTests(unittest.TestCase):
    """Pin the skill_path corpus the SQL validator must agree with.

    private.validate_agent_manifest (migration 20260806200000) carries a POSIX
    ERE translation of REGISTRY.SKILL_PATH_PATTERN. The two are the two ends of
    one contract: the sidecar rejects a bad path first, the database rejects it
    for any caller that bypasses the sidecar. If they drift, a manifest the
    sidecar accepts gets a check_violation at registration time (or worse, the
    reverse). This freezes a shared corpus so a change to one side that is not
    mirrored in the other fails here, naming the migration to fix.
    """

    ACCEPTED = (
        "/opt/data/skills/agents/fintech-digest/SKILL.md",
        "/opt/data/profiles/fintech-digest/skills/fintech-digest/SKILL.md",
        "/opt/data/profiles/a-b/skills/x/SKILL.md",
        "/opt/data/skills/x",
    )
    REJECTED = (
        "/opt/data/skills/../secrets/SKILL.md",
        "/opt/data/profiles/SKILL.md",
        "/opt/data/profiles/-bad/skills/x/SKILL.md",  # slug cannot start with '-'
        "/opt/data/profiles/Bad/skills/x/SKILL.md",   # slug is lowercase only
        "/etc/passwd",
        "relative/SKILL.md",
    )

    def test_python_regex_verdict_matches_the_frozen_corpus(self) -> None:
        # normalize_skill_path also blocks '..' independently of the pattern,
        # matching the migration's `like '%..%'` guard, so test through it.
        for path in self.ACCEPTED:
            with self.subTest(accept=path):
                self.assertEqual(REGISTRY.normalize_skill_path(path), path)
        for path in self.REJECTED:
            with self.subTest(reject=path), self.assertRaises(REGISTRY.RegistryError):
                REGISTRY.normalize_skill_path(path)

    def test_slug_is_normalized_from_loose_input(self) -> None:
        self.assertEqual(REGISTRY.normalize_slug("Fintech Digest"), "fintech-digest")
        self.assertEqual(REGISTRY.normalize_slug("  Brandon's Agent!  "), "brandon-s-agent")

    def test_slug_rejects_input_that_cannot_form_an_identifier(self) -> None:
        for bad in ("", "!!", "ab", "x" * 200):
            with self.subTest(slug=bad), self.assertRaises(REGISTRY.RegistryError):
                REGISTRY.normalize_slug(bad)

    def test_toolsets_are_required_and_bounded(self) -> None:
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_toolsets(None)
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_toolsets([])
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_toolsets(["web"] * 31)
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_toolsets(["Web Search!"])

    def test_toolsets_are_deduplicated_and_lowercased(self) -> None:
        self.assertEqual(REGISTRY.normalize_toolsets(["Web", "web", "x_search"]), ["web", "x_search"])

    def test_domains_are_validated(self) -> None:
        self.assertEqual(REGISTRY.normalize_domains(["Reddit.com", "reddit.com"]), ["reddit.com"])
        self.assertEqual(REGISTRY.normalize_domains(None), [])
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_domains(["http://reddit.com"])
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_domains(["a.com"] * 41)

    def test_cron_expression_and_timezone_are_validated(self) -> None:
        self.assertEqual(
            REGISTRY.normalize_cron({"expression": "0 9 * * *"}),
            {"expression": "0 9 * * *", "timezone": "UTC"},
        )
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_cron({"expression": "0 9 * * *; rm -rf /"})
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_cron({"expression": "", "timezone": "UTC"})
        with self.assertRaises(REGISTRY.RegistryError):
            REGISTRY.normalize_cron("0 9 * * *")

    def test_instructions_are_bounded(self) -> None:
        registry, _ = make_registry()
        with self.assertRaises(REGISTRY.RegistryError):
            registry.register(**{**VALID, "instructions": ""})
        with self.assertRaises(REGISTRY.RegistryError):
            registry.register(**{**VALID, "instructions": "x" * 20_001})

    def test_name_is_bounded(self) -> None:
        registry, _ = make_registry()
        with self.assertRaises(REGISTRY.RegistryError):
            registry.register(**{**VALID, "name": ""})
        with self.assertRaises(REGISTRY.RegistryError):
            registry.register(**{**VALID, "name": "x" * 81})

    def test_validation_runs_before_any_supabase_call(self) -> None:
        registry, session = make_registry()
        with self.assertRaises(REGISTRY.RegistryError):
            registry.register(**{**VALID, "skill_path": "/etc/passwd"})
        self.assertEqual(session.calls, [])


class ListAndRetireTests(unittest.TestCase):
    def test_list_returns_the_runtime_scoped_agents(self) -> None:
        entries = [{"slug": "fintech-digest-11111111", "name": "Fintech Digest"}]
        registry, session = make_registry({"list_runtime_agent_definitions": entries})
        self.assertEqual(registry.list_agents(), entries)
        self.assertEqual(session.calls[0][1], {"target_runtime_id": RUNTIME_ID})

    def test_list_tolerates_an_unexpected_shape(self) -> None:
        registry, _ = make_registry({"list_runtime_agent_definitions": None})
        self.assertEqual(registry.list_agents(), [])

    def test_retire_resolves_the_plain_slug_to_the_scoped_one(self) -> None:
        registry, session = make_registry(
            {
                "list_runtime_agent_definitions": [{"slug": "fintech-digest-11111111"}],
                "retire_runtime_agent_definition": {"status": "archived"},
            }
        )
        registry.retire(slug="Fintech Digest", reason="No longer needed")
        retire_call = [call for call in session.calls if call[0] == "retire_runtime_agent_definition"][0]
        self.assertEqual(retire_call[1]["target_slug"], "fintech-digest-11111111")
        self.assertEqual(retire_call[1]["target_runtime_id"], RUNTIME_ID)

    def test_retiring_an_unknown_agent_fails_closed(self) -> None:
        registry, _ = make_registry({"list_runtime_agent_definitions": []})
        with self.assertRaises(REGISTRY.RegistryError) as raised:
            registry.retire(slug="missing-agent")
        self.assertEqual(raised.exception.code, "not_found")


class ResponseTests(unittest.TestCase):
    def test_a_response_without_an_agent_id_is_treated_as_failure(self) -> None:
        registry, _ = make_registry({"register_runtime_agent_definition": {"unexpected": True}})
        with self.assertRaises(REGISTRY.RegistryError) as raised:
            registry.register(**VALID)
        self.assertEqual(raised.exception.code, "registration_failed")


class RateLimitTests(unittest.TestCase):
    def test_limiter_accepts_up_to_the_limit_then_rejects(self) -> None:
        limiter = REGISTRY.SlidingWindowLimiter(limit=3, window_seconds=60)
        self.assertTrue(limiter.allow())
        self.assertTrue(limiter.allow())
        self.assertTrue(limiter.allow())
        self.assertFalse(limiter.allow())

    def test_limiter_recovers_after_the_window_elapses(self) -> None:
        limiter = REGISTRY.SlidingWindowLimiter(limit=2, window_seconds=0.05)
        self.assertTrue(limiter.allow())
        self.assertTrue(limiter.allow())
        self.assertFalse(limiter.allow())
        time.sleep(0.06)
        self.assertTrue(limiter.allow())

    def test_guard_rejects_over_limit_calls(self) -> None:
        guard = REGISTRY.ToolCallGuard(limit=2, window_seconds=60)
        self.assertIn('"ok":true', guard.run("list_agents", None, lambda: []))
        self.assertIn('"ok":true', guard.run("list_agents", None, lambda: []))
        limited = guard.run("list_agents", None, lambda: [])
        self.assertIn("rate_limited", limited)
        self.assertNotIn('"ok":true', limited)


class RequestIdTests(unittest.TestCase):
    def test_repeated_request_id_returns_the_cached_result_without_re_executing(self) -> None:
        guard = REGISTRY.ToolCallGuard(limit=100, window_seconds=60)
        calls: list[int] = []

        def operate() -> dict[str, str]:
            calls.append(1)
            return {"agent_id": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}

        first = guard.run("register_agent", "req-abc-123", operate)
        second = guard.run("register_agent", "req-abc-123", operate)
        self.assertEqual(first, second)
        self.assertEqual(len(calls), 1)

    def test_failed_results_are_not_cached(self) -> None:
        guard = REGISTRY.ToolCallGuard(limit=100, window_seconds=60)
        calls: list[int] = []

        def failing() -> None:
            calls.append(1)
            raise REGISTRY.RegistryError("supabase_error", "boom")

        first = guard.run("register_agent", "req-fail", failing)
        second = guard.run("register_agent", "req-fail", failing)
        self.assertIn("supabase_error", first)
        self.assertIn("supabase_error", second)
        self.assertEqual(len(calls), 2)

    def test_invalid_request_id_is_an_error_result(self) -> None:
        guard = REGISTRY.ToolCallGuard(limit=100, window_seconds=60)
        result = guard.run("register_agent", "has spaces", lambda: {"agent_id": "x"})
        self.assertIn("invalid_argument", result)


class AuditTests(unittest.TestCase):
    def test_register_records_an_audit_event_for_the_runtime(self) -> None:
        registry, session = make_registry()
        registry.register(**VALID)
        self.assertEqual(session.calls[0][0], "register_runtime_agent_definition")
        audit_name, audit_payload = session.calls[1]
        self.assertEqual(audit_name, "record_runtime_agent_audit_event")
        self.assertEqual(audit_payload["target_runtime_id"], RUNTIME_ID)
        self.assertEqual(audit_payload["target_event_type"], "agent.registered")
        self.assertEqual(audit_payload["target_object_id"], "fintech-digest")

    def test_update_marks_the_event_as_agent_updated(self) -> None:
        registry, session = make_registry()
        registry.register(**VALID, event_type="agent.updated")
        _, audit_payload = session.calls[1]
        self.assertEqual(audit_payload["target_event_type"], "agent.updated")

    def test_retire_records_an_audit_event_with_the_scoped_slug(self) -> None:
        registry, session = make_registry(
            {
                "list_runtime_agent_definitions": [{"slug": "fintech-digest-11111111"}],
                "retire_runtime_agent_definition": {"status": "archived"},
            }
        )
        registry.retire(slug="fintech-digest", reason="No longer needed")
        audit = [
            payload
            for name, payload in session.calls
            if name == "record_runtime_agent_audit_event"
        ][0]
        self.assertEqual(audit["target_event_type"], "agent.retired")
        self.assertEqual(audit["target_object_id"], "fintech-digest-11111111")

    def test_audit_failure_is_best_effort_and_does_not_fail_the_registration(self) -> None:
        class FlakySession(FakeSession):
            def rpc(self, name: str, payload: dict[str, Any]) -> Any:
                if name == "record_runtime_agent_audit_event":
                    raise REGISTRY.RegistryError("supabase_error", "audit unavailable")
                return super().rpc(name, payload)

        registry = REGISTRY.AgentRegistry(FlakySession(), RUNTIME_ID)
        result = registry.register(**VALID)
        self.assertIn("agent_id", result)


class HealthTests(unittest.TestCase):
    def _bare_session(self) -> REGISTRY.SupabaseSession:
        session = REGISTRY.SupabaseSession.__new__(REGISTRY.SupabaseSession)
        session.base_url = "https://example.supabase.co"
        return session

    def test_ping_is_true_when_supabase_answers(self) -> None:
        class FakeResponse:
            status = 200

            def __enter__(self) -> "FakeResponse":
                return self

            def __exit__(self, *exc: object) -> bool:
                return False

        with mock.patch("urllib.request.urlopen", return_value=FakeResponse()):
            self.assertTrue(self._bare_session().ping())

    def test_ping_is_true_even_for_an_error_status(self) -> None:
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=urllib.error.HTTPError(
                "https://example.supabase.co", 503, "unavailable", None, None
            ),
        ):
            self.assertTrue(self._bare_session().ping())

    def test_ping_is_false_when_supabase_is_unreachable(self) -> None:
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=urllib.error.URLError("no route to host"),
        ):
            self.assertFalse(self._bare_session().ping())


class BearerAuthTests(unittest.TestCase):
    """H1: the registry sidecar holds the Supabase registrar credential and must
    reject any MCP request without a matching per-runtime bearer."""

    TOKEN = "agent-registry-token-at-least-32-bytes-long"

    def setUp(self) -> None:
        self._original = REGISTRY.AGENT_REGISTRY_TOKEN
        REGISTRY.AGENT_REGISTRY_TOKEN = self.TOKEN
        self.addCleanup(setattr, REGISTRY, "AGENT_REGISTRY_TOKEN", self._original)

    def test_correct_bearer_is_accepted(self) -> None:
        self.assertTrue(REGISTRY.bearer_authorized(f"Bearer {self.TOKEN}"))

    def test_wrong_bearer_is_rejected(self) -> None:
        self.assertFalse(REGISTRY.bearer_authorized(f"Bearer {self.TOKEN}x"))
        self.assertFalse(REGISTRY.bearer_authorized("Bearer nope"))

    def test_missing_header_is_rejected(self) -> None:
        self.assertFalse(REGISTRY.bearer_authorized(None))
        self.assertFalse(REGISTRY.bearer_authorized(""))

    def test_raw_token_without_bearer_scheme_is_rejected(self) -> None:
        self.assertFalse(REGISTRY.bearer_authorized(self.TOKEN))

    def test_unset_token_fails_closed_even_with_a_matching_header(self) -> None:
        REGISTRY.AGENT_REGISTRY_TOKEN = ""
        self.assertFalse(REGISTRY.bearer_authorized("Bearer "))

    def test_short_token_fails_closed(self) -> None:
        REGISTRY.AGENT_REGISTRY_TOKEN = "short-token"
        self.assertFalse(REGISTRY.bearer_authorized("Bearer short-token"))


SESSION_ID = "aaaaaaaa-1111-4111-8111-111111111111"
ACTION_ID = "bbbbbbbb-2222-4222-8222-222222222222"


class BrowserBrokerTests(unittest.TestCase):
    def make_broker(self, responses=None):  # noqa: ANN001
        session = FakeSession({"browser_installation_for_profile": SESSION_ID, **(responses or {})})
        return REGISTRY.BrowserBroker(session, RUNTIME_ID, profile_provider=lambda: "support"), session

    def test_pursue_enqueues_bounded_goal_with_existing_profile_scope(self):
        broker, session = self.make_broker({"request_browser_action": ACTION_ID,
            "browser_action_result_for_profile": {"status": "succeeded"}})
        broker.pursue(session_id=SESSION_ID, goal="Find red shoes", max_steps=5)
        name, payload = session.calls[1]
        self.assertEqual(name, "request_browser_action")
        self.assertEqual(payload["target_action"], "pursue")
        self.assertEqual(payload["target_args"], {"goal":"Find red shoes", "max_steps":5})

    def test_pursue_rejects_invalid_budget_before_enqueuing(self):
        broker, session = self.make_broker()
        for budget in (True, 0, 41, 1.5, "5"):
            with self.assertRaises(REGISTRY.RegistryError):
                broker.pursue(session_id=SESSION_ID, goal="x", max_steps=budget)
        self.assertEqual(session.calls, [])

    def test_request_session_scopes_to_this_runtime_and_returns_session_id(self) -> None:
        broker, session = self.make_broker({"request_browser_session_for_runtime": SESSION_ID})
        result = broker.request_session(domain="notion.so", action="find pricing", action_level=1)
        name, payload = session.calls[1]
        self.assertEqual(name, "request_browser_session_for_runtime")
        self.assertEqual(payload["target_runtime_id"], RUNTIME_ID)
        self.assertEqual(payload["target_domain"], "notion.so")
        self.assertEqual(payload["target_action_level"], 1)
        self.assertEqual(result["session_id"], SESSION_ID)
        self.assertEqual(result["status"], "queued")

    def test_session_defaults_to_isolated_browser_and_starts_queued(self) -> None:
        broker, _ = self.make_broker({"request_browser_session_for_runtime": SESSION_ID})
        result = broker.request_session(
            domain="billing.stripe.com",
            action="refund an invoice",
            action_level=2,
            agent_slug="finance-bot",
        )
        self.assertEqual(result["status"], "queued")
        self.assertEqual(result["provider"], "steel")

    def test_request_session_can_opt_into_own_chrome(self) -> None:
        broker, session = self.make_broker({"request_browser_session_for_runtime": SESSION_ID})
        broker.request_session(
            domain="example.com",
            action="browse",
            action_level=0,
            agent_slug="finance-bot",
            use_own_chrome=True,
        )
        _, payload = session.calls[1]
        self.assertEqual(payload["target_provider"], "agent_browser")

    def test_request_session_rejects_invalid_level_before_any_rpc(self) -> None:
        broker, session = self.make_broker()
        with self.assertRaises(REGISTRY.RegistryError):
            broker.request_session(domain="notion.so", action="browse", action_level=9)
        self.assertEqual(session.calls, [])

    def test_execute_enqueues_and_polls_until_terminal(self) -> None:
        class QueueSession(FakeSession):
            def __init__(self) -> None:
                super().__init__()
                self._status_calls = 0

            def rpc(self, name: str, payload: dict[str, Any]) -> Any:
                self.calls.append((name, payload))
                if name == "browser_installation_for_profile":
                    return SESSION_ID
                if name == "request_browser_action":
                    return ACTION_ID
                if name == "browser_action_result_for_profile":
                    self._status_calls += 1
                    if self._status_calls < 3:
                        return {"status": "pending", "action_id": ACTION_ID}
                    return {
                        "status": "succeeded",
                        "action_id": ACTION_ID,
                        "result": {"url": "https://notion.so", "title": "Notion"},
                    }
                return {}

        broker = REGISTRY.BrowserBroker(QueueSession(), RUNTIME_ID, profile_provider=lambda: "support")
        result = broker.execute(
            session_id=SESSION_ID,
            action="navigate",
            args={"url": "https://notion.so"},
            agent_slug="notion-bot",
            poll_timeout=30.0,
        )
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["result"]["title"], "Notion")

    def test_execute_rejects_unknown_action(self) -> None:
        broker, session = self.make_broker()
        with self.assertRaises(REGISTRY.RegistryError):
            broker.execute(session_id=SESSION_ID, action="rm-rf", args={})
        self.assertEqual(session.calls, [])

    def test_execute_returns_pending_after_deadline(self) -> None:
        broker, _ = self.make_broker(
            {
                "request_browser_action": ACTION_ID,
                "browser_action_result_for_profile": {"status": "pending", "action_id": ACTION_ID},
            }
        )
        result = broker.execute(session_id=SESSION_ID, action="wait", args={"ms": 100}, poll_timeout=0.1)
        self.assertEqual(result["status"], "pending")
        self.assertEqual(result["action_id"], ACTION_ID)

    def test_status_returns_session_and_events(self) -> None:
        broker, session = self.make_broker(
            {"browser_session_status_for_profile": {"session": {"status": "running"}, "events": []}}
        )
        result = broker.status(session_id=SESSION_ID)
        name, payload = session.calls[0]
        self.assertEqual(name, "browser_session_status_for_profile")
        self.assertEqual(payload["target_runtime_id"], RUNTIME_ID)
        self.assertEqual(result["session"]["status"], "running")

    def test_broker_refuses_a_non_uuid_runtime_scope(self) -> None:
        with self.assertRaises(RuntimeError):
            REGISTRY.BrowserBroker(FakeSession(), "not-a-uuid")

    def test_browser_has_no_runtime_argument_to_override(self) -> None:
        broker, _ = self.make_broker()
        with self.assertRaises(TypeError):
            broker.request_session(
                domain="notion.so",
                action="browse",
                action_level=0,
                target_runtime_id=OTHER_RUNTIME_ID,
            )


class SuggestTaskTests(unittest.TestCase):
    """Proposals are scoped to this runtime and never carry an owner argument."""

    SUGGESTION_ID = "11111111-2222-4333-8444-555555555555"

    def test_suggestion_is_pinned_to_this_runtime(self) -> None:
        registry, session = make_registry({"suggest_runtime_task": self.SUGGESTION_ID})
        result = registry.suggest_task(title="Draft the Q3 board update")
        call = [entry for entry in session.calls if entry[0] == "suggest_runtime_task"][0]
        self.assertEqual(call[1]["target_runtime_id"], RUNTIME_ID)
        # The owner is derived server-side; no caller-supplied user argument
        # may exist, or one runtime could file into another person's queue.
        self.assertNotIn("target_user_id", call[1])
        self.assertEqual(result["status"], "awaiting_owner")
        self.assertEqual(result["suggestion_id"], self.SUGGESTION_ID)

    def test_a_suggestion_needs_a_title(self) -> None:
        registry, _ = make_registry({"suggest_runtime_task": self.SUGGESTION_ID})
        with self.assertRaises(REGISTRY.RegistryError):
            registry.suggest_task(title="")

    def test_an_unconfirmed_suggestion_fails_closed(self) -> None:
        registry, _ = make_registry({"suggest_runtime_task": None})
        with self.assertRaises(REGISTRY.RegistryError) as raised:
            registry.suggest_task(title="Draft the Q3 board update")
        self.assertEqual(raised.exception.code, "suggest_failed")

    def test_optional_fields_pass_through(self) -> None:
        registry, session = make_registry({"suggest_runtime_task": self.SUGGESTION_ID})
        registry.suggest_task(
            title="Draft the Q3 board update",
            body="Pull the numbers from the finance sheet first.",
            reason="You said this was due Friday.",
            conversation_id="hub_1234",
            request_id="turn-42",
        )
        payload = [entry for entry in session.calls if entry[0] == "suggest_runtime_task"][0][1]
        self.assertEqual(payload["target_reason"], "You said this was due Friday.")
        self.assertEqual(payload["target_source_conversation_id"], "hub_1234")
        self.assertEqual(payload["target_idempotency_key"], "turn-42")


if __name__ == "__main__":
    unittest.main()

class ProfileRoutineMetadataTests(unittest.TestCase):
    INSTALLATION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    OTHER_INSTALLATION = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'

    def fixture(self, *, can_control=True):
        return make_registry({
            'list_runtime_routine_profiles': [
                {'installation_id': None, 'profile': 'default', 'can_control': True},
                {'installation_id': self.INSTALLATION, 'profile': 'researcher', 'can_control': can_control},
                {'installation_id': self.OTHER_INSTALLATION, 'profile': 'analyst', 'can_control': True},
            ],
            'list_runtime_routines': [{'routine_id': 'same-id', 'description': 'Default'}],
            'list_runtime_profile_routines': [{'routine_id': 'same-id', 'profile': 'researcher', 'description': 'Named'}],
            'set_runtime_profile_routine_description': {'routine_id': 'same-id', 'profile': 'researcher', 'description': 'Edited'},
        })

    def test_same_id_selects_exact_authorized_installation_for_read_and_edit(self):
        registry, session = self.fixture()
        self.assertEqual(registry.list_routines()[0]['description'], 'Default')
        self.assertEqual(registry.list_routines(installation_id=self.INSTALLATION)[0]['description'], 'Named')
        saved = registry.update_routine_description(routine_id='same-id', description='Edited', installation_id=self.INSTALLATION)
        self.assertEqual(saved['profile'], 'researcher')
        self.assertEqual(session.calls[-1], ('set_runtime_profile_routine_description', {
            'target_runtime_id': RUNTIME_ID, 'target_profile': 'researcher',
            'target_routine_id': 'same-id', 'target_description': 'Edited',
        }))

    def test_signed_profile_cannot_select_another_installation_or_default(self):
        registry, session = self.fixture()
        with self.assertRaises(REGISTRY.RegistryError):
            registry.update_routine_description(routine_id='same-id', description='Edited',
                installation_id=self.OTHER_INSTALLATION, execution_profile='researcher')
        self.assertFalse(any(name.startswith('set_') for name, _ in session.calls))
        self.assertEqual(registry.list_routines(execution_profile='researcher')[0]['description'], 'Named')
        self.assertEqual(session.calls[-1][1]['target_profile'], 'researcher')

    def test_unlisted_installation_and_readonly_operator_fail_before_write(self):
        for installation, control in [(OTHER_RUNTIME_ID, True), (self.INSTALLATION, False)]:
            registry, session = self.fixture(can_control=control)
            with self.assertRaises(REGISTRY.RegistryError):
                registry.update_routine_description(routine_id='same-id', description='Edited', installation_id=installation)
            self.assertFalse(any(name.startswith('set_') for name, _ in session.calls))

    def test_mismatched_profile_response_is_not_success_and_never_falls_back(self):
        registry, session = self.fixture()
        session.responses['set_runtime_profile_routine_description']['profile'] = 'default'
        with self.assertRaises(REGISTRY.RegistryError):
            registry.update_routine_description(routine_id='same-id', description='Edited', installation_id=self.INSTALLATION)
        self.assertNotIn('set_runtime_routine_description', [name for name, _ in session.calls])
        session.responses['list_runtime_profile_routines'][0]['profile'] = 'analyst'
        with self.assertRaises(REGISTRY.RegistryError):
            registry.list_routines(installation_id=self.INSTALLATION)

    def test_invalid_installation_is_rejected_without_network(self):
        registry, session = self.fixture()
        for value in ['', 'researcher', '../default', 12]:
            with self.assertRaises(REGISTRY.RegistryError):
                registry.list_routines(installation_id=value)
        self.assertEqual(session.calls, [])
