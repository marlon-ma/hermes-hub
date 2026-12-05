"""Tests for personal_composio_broker.py — no network, fake Composio transport.

The HTTP surface is exercised end-to-end against a real ThreadingHTTPServer on
127.0.0.1 with an injected transport callable, so auth, rate limiting, body
caps, and JSON encoding are all tested as wired, not as units in isolation.

SECURITY PRIME DIRECTIVE coverage: the cross-user execution test proves that
runtime A's token can never execute against a connected account owned by
user B's derived identity, and the identity-parity test pins the Python
derivation to the exact TypeScript vector from lib/composio/identity.test.ts.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import personal_composio_broker as broker

SALT_A = "salt-A-0123456789-0123456789-0123456789"

USER_A = "11111111-2222-3333-4444-555555555555"
USER_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

# Parity vector computed with lib/composio/identity.ts (SALT_A + USER_A from
# identity.test.ts):
#   node -e 'const {createHmac}=require("node:crypto");
#     console.log("cmp_p_"+createHmac("sha256","salt-A-0123456789-0123456789-0123456789")
#       .update("personal:v1:11111111-2222-3333-4444-555555555555")
#       .digest("base64url"))'
TS_IDENTITY_VECTOR = "cmp_p__83AvNW-OEFAYgN-fQzgG-nh6pzWEtwdiOgQbCD5nOU"

RUNTIME_A = "0f8fad5b-d9cb-469f-a165-70867728950e"
RUNTIME_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
TOKEN_A = "runtime-a-token-0123456789-0123456789-abcdef"
TOKEN_B = "runtime-b-token-0123456789-0123456789-abcdef"

APPROVAL_ID = "3e0170e3-42f7-4f93-a6b4-52b0a80c1701"

REPO_POLICY_JSON = (
    Path(__file__).resolve().parent.parent / "lib" / "composio" / "policy-catalog.json"
)

TEST_CATALOG = [
    {
        "toolkit": "github",
        "tool": "GITHUB_LIST_REPOSITORY_ISSUES",
        "version": "v1",
        "decision": "read",
        "maxOutputBytes": 65536,
        "argumentRules": {
            "allow": ["owner", "repo", "state", "per_page", "page"],
            "caps": {"per_page": 30, "page": 20},
        },
    },
    {
        "toolkit": "github",
        "tool": "GITHUB_TINY_READ",
        "version": "v1",
        "decision": "read",
        "maxOutputBytes": 64,
        "argumentRules": {"allow": ["owner"]},
    },
    {
        "toolkit": "github",
        "tool": "GITHUB_CREATE_AN_ISSUE_COMMENT",
        "version": "v1",
        "decision": "approval",
        "approvalAction": "github.issue_comment.create",
        "maxOutputBytes": 16384,
        "argumentRules": {"allow": ["owner", "repo", "issue_number", "body"]},
        "redactSummaryFields": ["body"],
    },
    {
        "toolkit": "github",
        "tool": "GITHUB_DELETE_A_REPOSITORY",
        "version": "v1",
        "decision": "blocked",
        "maxOutputBytes": 1024,
    },
]


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


REGISTRY = {
    sha256_hex(TOKEN_A): {"runtime_id": RUNTIME_A, "user_id": USER_A},
    sha256_hex(TOKEN_B): {"runtime_id": RUNTIME_B, "user_id": USER_B},
}

DERIVED_A = broker.derive_personal_composio_user_id(SALT_A, USER_A)
DERIVED_B = broker.derive_personal_composio_user_id(SALT_A, USER_B)


def private_account(account_id: str, owner_derived_id: str, **extra):
    # Live v3 row shape (verified 2026-08-26): toolkit slug nested under
    # toolkit.slug, ACL under experimental.account_type.
    payload = {
        "id": account_id,
        "user_id": owner_derived_id,
        "toolkit": {"slug": "github"},
        "status": "ACTIVE",
        "experimental": {"account_type": "PRIVATE"},
    }
    payload.update(extra)
    return payload


class FakeComposio:
    """Scriptable stand-in for the Composio REST API. Records every call."""

    def __init__(self):
        self.calls = []
        # Each result is (status, payload) or an Exception instance to raise.
        self.account_result = (200, private_account("ca_alpha", DERIVED_A))
        self.list_result = (200, {"items": [private_account("ca_alpha", DERIVED_A)]})
        self.execute_result = (
            200,
            {"successful": True, "data": {"ok": 1}, "error": None},
        )
        self.schema_result = (200, {"slug": "GITHUB_LIST_REPOSITORY_ISSUES"})
        # GET /tools?toolkit_slug=... — the live listing an uncatalogued
        # toolkit is discovered through.
        self.toolkit_tools_result = (200, {"items": []})

    def __call__(self, method, path, query=None, body=None):
        self.calls.append((method, path, query, body))
        if path.startswith("/tools/execute/"):
            result = self.execute_result
        elif path.startswith("/tools?"):
            result = self.toolkit_tools_result
        elif path == "/connected_accounts":
            result = self.list_result
        elif path.startswith("/connected_accounts/"):
            result = self.account_result
        elif path.startswith("/tools/"):
            result = self.schema_result
        else:
            raise AssertionError(f"unexpected upstream path {path}")
        if isinstance(result, Exception):
            raise result
        return result

    def paths(self):
        return [call[1] for call in self.calls]


class BrokerHttpTestCase(unittest.TestCase):
    """Base: one broker server per test, torn down cleanly."""

    def setUp(self):
        self.fake = FakeComposio()
        self.audit_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.audit_dir.cleanup)
        self.state = broker.BrokerState(
            salt=SALT_A,
            catalog=[dict(entry) for entry in TEST_CATALOG],
            registry_loader=lambda: dict(REGISTRY),
            audit=broker.AuditLog(self.audit_dir.name),
            transport=self.fake,
            kill_switch_loader=self.make_kill_switch_loader(),
        )
        self.server = broker.create_server(self.state, host="127.0.0.1", port=0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def make_kill_switch_loader(self):
        """Default: no kill file configured (everything enabled).
        KillSwitchTests overrides this with a file-backed loader."""
        return None

    def request(self, path, body=None, token=TOKEN_A, method="POST", raw_body=None):
        url = f"http://127.0.0.1:{self.port}{path}"
        data = None
        if method == "POST":
            data = raw_body if raw_body is not None else json.dumps(body or {}).encode()
        request = urllib.request.Request(url, data=data, method=method)
        if token is not None:
            request.add_header("Authorization", f"Bearer {token}")
        request.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            with error:
                raw = error.read()
            return error.code, json.loads(raw) if raw else {}

    def execute_body(self, **overrides):
        body = {
            "toolkit": "github",
            "tool": "GITHUB_LIST_REPOSITORY_ISSUES",
            "version": "v1",
            "connected_account_id": "ca_alpha",
            "arguments": {"owner": "hawala", "repo": "hermes"},
        }
        body.update(overrides)
        return body

    def audit_lines(self):
        lines = []
        for name in sorted(os.listdir(self.audit_dir.name)):
            with open(os.path.join(self.audit_dir.name, name), encoding="utf-8") as handle:
                lines.extend(line for line in handle.read().splitlines() if line)
        return lines


class AuthTests(BrokerHttpTestCase):
    def test_healthz_is_unauthenticated(self):
        status, payload = self.request("/healthz", token=None, method="GET")
        self.assertEqual((status, payload), (200, {"ok": True}))

    def test_missing_token_is_401(self):
        status, payload = self.request("/v1/execute", self.execute_body(), token=None)
        self.assertEqual(status, 401)
        self.assertEqual(payload, {"error": "unauthorized"})
        self.assertEqual(self.fake.calls, [])

    def test_short_token_is_401(self):
        status, payload = self.request("/v1/execute", self.execute_body(), token="short")
        self.assertEqual(status, 401)
        self.assertEqual(payload, {"error": "unauthorized"})

    def test_unknown_token_is_401(self):
        unknown = "unknown-token-0123456789-0123456789-0123456789"
        status, payload = self.request("/v1/execute", self.execute_body(), token=unknown)
        self.assertEqual(status, 401)
        self.assertEqual(payload, {"error": "unauthorized"})
        self.assertEqual(self.fake.calls, [])


class OwnershipTests(BrokerHttpTestCase):
    def test_runtime_a_cannot_execute_against_user_b_account(self):
        # SECURITY PRIME DIRECTIVE: Composio says the account belongs to B's
        # derived identity; A's token must be refused and nothing executed.
        self.fake.account_result = (200, private_account("ca_beta", DERIVED_B))
        status, payload = self.request(
            "/v1/execute", self.execute_body(connected_account_id="ca_beta")
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "account_ownership_mismatch"})
        self.assertFalse(
            any(path.startswith("/tools/execute/") for path in self.fake.paths())
        )

    def test_non_private_account_is_refused(self):
        self.fake.account_result = (
            200,
            private_account("ca_alpha", DERIVED_A, is_shared=True),
        )
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "account_ownership_mismatch"})
        self.assertFalse(
            any(path.startswith("/tools/execute/") for path in self.fake.paths())
        )

    def test_shared_visibility_field_is_refused(self):
        self.fake.account_result = (
            200,
            private_account("ca_alpha", DERIVED_A, visibility="SHARED"),
        )
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "account_ownership_mismatch"})

    def test_shared_account_type_is_refused(self):
        # The live ACL shape (verified 2026-08-26): experimental.account_type.
        self.fake.account_result = (
            200,
            private_account(
                "ca_alpha", DERIVED_A, experimental={"account_type": "SHARED"}
            ),
        )
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "account_ownership_mismatch"})

    def test_unknown_account_answers_like_a_foreign_one(self):
        self.fake.account_result = (404, None)
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "account_ownership_mismatch"})

    def test_accounts_endpoint_drops_foreign_and_shared_rows(self):
        self.fake.list_result = (
            200,
            {
                "items": [
                    private_account("ca_alpha", DERIVED_A, alias="mine"),
                    private_account("ca_beta", DERIVED_B),
                    private_account("ca_shared", DERIVED_A, is_shared=True),
                ]
            },
        )
        status, payload = self.request("/v1/accounts", {})
        self.assertEqual(status, 200)
        self.assertEqual(
            payload,
            {
                "accounts": [
                    {
                        "connected_account_id": "ca_alpha",
                        "toolkit": "github",
                        "status": "ACTIVE",
                        "label": "mine",
                    }
                ]
            },
        )
        # The upstream query is scoped to the CALLER's derived id — never one
        # taken from the request.
        method, path, query, _body = self.fake.calls[0]
        self.assertEqual((method, path), ("GET", "/connected_accounts"))
        self.assertEqual(query, {"user_ids": DERIVED_A})


class PolicyRefusalTests(BrokerHttpTestCase):
    def refusal(self, expected_error, **overrides):
        status, payload = self.request("/v1/execute", self.execute_body(**overrides))
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": expected_error})
        # Refusals must happen before ANY upstream traffic.
        self.assertEqual(self.fake.calls, [])

    def test_uncatalogued_read_is_no_longer_refused(self):
        # Absence stopped meaning refusal when the catalog was opened up: an
        # unreviewed read runs under the generated policy. Parity assertions
        # for the generated behaviour live in GeneratedPolicyTests below.
        result = broker.evaluate_tool_policy(
            [], "github", "GITHUB_LIST_NOT_IN_CATALOG", "v9", "ca_probe", {}
        )
        self.assertEqual(result["kind"], "allowed")

    def test_uncatalogued_write_requires_approval(self):
        result = broker.evaluate_tool_policy(
            [], "github", "GITHUB_CREATE_NOT_IN_CATALOG", "v9", "ca_probe", {}
        )
        self.assertEqual(result["kind"], "approval_required")

    def test_blocked_tool_refused(self):
        self.refusal("blocked", tool="GITHUB_DELETE_A_REPOSITORY", arguments={})

    def test_missing_account_refused_first(self):
        # account_required wins even for an uncatalogued tool — same order as
        # evaluateToolPolicy in lib/composio/policy.ts, and it still refuses
        # before the generated policy is ever consulted.
        self.refusal(
            "account_required", tool="GITHUB_NOT_IN_CATALOG", connected_account_id=None
        )

    def test_blank_account_refused(self):
        self.refusal("account_required", connected_account_id="   ")

    def test_disallowed_argument_refused(self):
        self.refusal(
            "argument_not_allowed",
            arguments={"owner": "hawala", "repo": "hermes", "evil": "x"},
        )

    def test_capped_argument_must_be_numeric(self):
        self.refusal(
            "argument_not_allowed",
            arguments={"owner": "hawala", "per_page": "9999"},
        )
        status, _ = self.request(
            "/v1/execute",
            self.execute_body(arguments={"owner": "hawala", "per_page": True}),
        )
        self.assertEqual(status, 403)


class ExecutionTests(BrokerHttpTestCase):
    def test_success_passes_bounded_arguments_and_derived_user(self):
        status, payload = self.request(
            "/v1/execute",
            self.execute_body(
                arguments={"owner": "hawala", "repo": "hermes", "per_page": 999, "page": 0}
            ),
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["successful"], True)
        self.assertEqual(payload["data"], {"ok": 1})
        execute_calls = [c for c in self.fake.calls if c[1].startswith("/tools/execute/")]
        self.assertEqual(len(execute_calls), 1)
        _method, path, _query, body = execute_calls[0]
        self.assertEqual(path, "/tools/execute/GITHUB_LIST_REPOSITORY_ISSUES")
        self.assertEqual(body["user_id"], DERIVED_A)
        self.assertEqual(body["connected_account_id"], "ca_alpha")
        self.assertEqual(body["version"], "v1")
        # Caps clamped: per_page 999 -> 30, page 0 -> 1.
        self.assertEqual(
            body["arguments"],
            {"owner": "hawala", "repo": "hermes", "per_page": 30, "page": 1},
        )

    def test_output_truncated_at_max_output_bytes_with_marker(self):
        big = "x" * 500
        self.fake.execute_result = (
            200,
            {"successful": True, "data": {"blob": big}, "error": None},
        )
        status, payload = self.request(
            "/v1/execute",
            self.execute_body(tool="GITHUB_TINY_READ", arguments={"owner": "hawala"}),
        )
        self.assertEqual(status, 200)
        data = payload["data"]
        self.assertIs(data["truncated"], True)
        serialized = json.dumps({"blob": big}, separators=(",", ":"))
        self.assertEqual(data["total_bytes"], len(serialized.encode()))
        self.assertGreater(data["total_bytes"], 64)
        self.assertLessEqual(len(data["data_prefix"]), 64)

    def test_output_truncation_honors_byte_ceiling_for_multibyte(self):
        # Multibyte JSON must not exceed the BYTE ceiling via a char-index slice.
        big = "界" * 500  # each char is 3 UTF-8 bytes
        self.fake.execute_result = (
            200,
            {"successful": True, "data": {"blob": big}, "error": None},
        )
        status, payload = self.request(
            "/v1/execute",
            self.execute_body(tool="GITHUB_TINY_READ", arguments={"owner": "hawala"}),
        )
        self.assertEqual(status, 200)
        data = payload["data"]
        self.assertIs(data["truncated"], True)
        self.assertLessEqual(len(data["data_prefix"].encode("utf-8")), 64)

    def test_small_output_is_not_truncated(self):
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 200)
        self.assertNotIn("truncated", payload["data"])

    def test_unsuccessful_execution_passes_through(self):
        self.fake.execute_result = (
            200,
            {"successful": False, "data": None, "error": "tool_failed"},
        )
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 200)
        self.assertEqual(payload["successful"], False)
        self.assertEqual(payload["error"], "tool_failed")


class ApprovalTests(BrokerHttpTestCase):
    def approval_body(self, **overrides):
        return self.execute_body(
            tool="GITHUB_CREATE_AN_ISSUE_COMMENT",
            arguments={"owner": "hawala", "repo": "hermes", "issue_number": 7, "body": "hi"},
            **overrides,
        )

    def test_approval_class_without_proposal_id_is_403(self):
        status, payload = self.request("/v1/execute", self.approval_body())
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "approval_required"})
        self.assertEqual(self.fake.calls, [])

    def test_malformed_proposal_uuid_is_400(self):
        status, payload = self.request(
            "/v1/execute", self.approval_body(approval_proposal_id="not-a-uuid")
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload, {"error": "invalid_approval_proposal"})
        self.assertEqual(self.fake.calls, [])

    def test_valid_proposal_id_executes(self):
        status, payload = self.request(
            "/v1/execute", self.approval_body(approval_proposal_id=APPROVAL_ID)
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])
        self.assertTrue(
            any(path.startswith("/tools/execute/") for path in self.fake.paths())
        )


class LimitTests(BrokerHttpTestCase):
    def test_request_over_64kb_is_413(self):
        raw = b"{" + b" " * (broker.MAX_BODY + 1) + b"}"
        status, payload = self.request("/v1/search", raw_body=raw)
        self.assertEqual(status, 413)
        self.assertEqual(payload, {"error": "request_too_large"})

    def test_rate_limit_is_per_runtime(self):
        for _ in range(30):
            status, _ = self.request("/v1/search", {})
            self.assertEqual(status, 200)
        status, payload = self.request("/v1/search", {})
        self.assertEqual(status, 429)
        self.assertEqual(payload, {"error": "rate_limited"})
        # Runtime B has its own bucket and is unaffected.
        status, _ = self.request("/v1/search", {}, token=TOKEN_B)
        self.assertEqual(status, 200)


class UpstreamFailureTests(BrokerHttpTestCase):
    def test_upstream_401_maps_to_502_and_leaks_nothing(self):
        # Even if Composio ever attached a body to its 401, the transport
        # contract discards error bodies; the mapping must not forward one.
        self.fake.account_result = (401, {"detail": "upstream-secret-detail"})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 502)
        self.assertEqual(payload, {"error": "upstream_auth_failed"})
        self.assertNotIn("upstream-secret-detail", json.dumps(payload))

    def test_upstream_403_maps_to_502(self):
        self.fake.account_result = (403, None)
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (502, {"error": "upstream_auth_failed"}))

    def test_upstream_429_maps_to_429(self):
        self.fake.execute_result = (429, None)
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (429, {"error": "upstream_rate_limited"}))

    def test_upstream_5xx_maps_to_502(self):
        self.fake.execute_result = (503, None)
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (502, {"error": "upstream_error"}))

    def test_upstream_timeout_maps_to_504(self):
        self.fake.execute_result = broker.UpstreamTimeoutError("/tools/execute/x")
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (504, {"error": "upstream_timeout"}))
        lines = self.audit_lines()
        self.assertEqual(json.loads(lines[-1])["outcome"], "timeout")


class AuditTests(BrokerHttpTestCase):
    def test_audit_line_per_call_without_arguments_or_raw_uuid(self):
        status, _ = self.request(
            "/v1/execute",
            self.execute_body(arguments={"owner": "sekrit-owner", "repo": "hermes"}),
        )
        self.assertEqual(status, 200)
        lines = self.audit_lines()
        self.assertEqual(len(lines), 1)
        raw = lines[0]
        record = json.loads(raw)
        self.assertEqual(record["runtime_id"], RUNTIME_A)
        self.assertEqual(record["user_id_digest"], sha256_hex(USER_A))
        self.assertEqual(record["toolkit"], "github")
        self.assertEqual(record["tool"], "GITHUB_LIST_REPOSITORY_ISSUES")
        self.assertEqual(record["version"], "v1")
        self.assertEqual(record["decision"], "read")
        self.assertEqual(record["connected_account_id"], "ca_alpha")
        self.assertEqual(record["outcome"], "ok")
        self.assertIn("ts", record)
        self.assertIn("response_bytes", record)
        self.assertIn("latency_ms", record)
        # NEVER: arguments, argument values, raw auth uuid, or tokens.
        self.assertNotIn("arguments", record)
        self.assertNotIn("sekrit-owner", raw)
        self.assertNotIn(USER_A, raw)
        self.assertNotIn(TOKEN_A, raw)

    def test_refusals_are_audited(self):
        # A blocked tool is the refusal that survives the open catalog; an
        # unknown one now runs under the generated policy instead.
        self.request(
            "/v1/execute",
            self.execute_body(tool="GITHUB_DELETE_A_REPOSITORY", arguments={}),
        )
        record = json.loads(self.audit_lines()[-1])
        self.assertEqual(record["outcome"], "refused")
        self.assertEqual(record["decision"], "blocked")

    def test_approval_proposal_id_is_audited(self):
        self.request(
            "/v1/execute",
            self.execute_body(
                tool="GITHUB_CREATE_AN_ISSUE_COMMENT",
                arguments={"owner": "a", "repo": "b", "issue_number": 1, "body": "hi"},
                approval_proposal_id=APPROVAL_ID,
            ),
        )
        record = json.loads(self.audit_lines()[-1])
        self.assertEqual(record["approval_proposal_id"], APPROVAL_ID)


class SearchAndSchemaTests(BrokerHttpTestCase):
    def test_search_lists_only_non_blocked_entries(self):
        status, payload = self.request("/v1/search", {})
        self.assertEqual(status, 200)
        tools = {item["tool"] for item in payload["tools"]}
        self.assertIn("GITHUB_LIST_REPOSITORY_ISSUES", tools)
        self.assertNotIn("GITHUB_DELETE_A_REPOSITORY", tools)

    def test_search_ranks_the_best_match_first(self):
        # "issue_comment" tokenizes to issue + comment, so the tool matching
        # both leads and the one matching only "issue" still appears. Recall
        # matters more than precision here: the agent reads the top of the
        # list, and a near-miss it can see beats an exact miss it cannot.
        status, payload = self.request("/v1/search", {"query": "issue_comment"})
        self.assertEqual(status, 200)
        tools = [item["tool"] for item in payload["tools"]]
        self.assertEqual(tools[0], "GITHUB_CREATE_AN_ISSUE_COMMENT")
        self.assertIn("GITHUB_LIST_REPOSITORY_ISSUES", tools)

    def test_search_matches_a_natural_language_request(self):
        """How an agent actually asks — and what used to return nothing.

        Matching was a literal substring test, so every multi-word request
        ("post to linkedin", "read my unread email") scored zero no matter
        which apps were connected. Single words worked, which is why this
        went unnoticed until Saad reported an app it could not find.
        """
        for query in ("list the open issues", "comment on an issue"):
            status, payload = self.request("/v1/search", {"query": query})
            self.assertEqual(status, 200)
            self.assertTrue(payload["tools"], f"{query!r} found nothing")

    def test_an_all_stopword_query_filters_on_nothing(self):
        # "to" is a substring of "repository": matching on stopwords returns an
        # arbitrary slice of the catalog while looking like a considered
        # answer. No meaningful terms means no filter, not noise.
        _, stopwords_only = self.request("/v1/search", {"query": "to my the"})
        _, unfiltered = self.request("/v1/search", {})
        self.assertEqual(
            [item["tool"] for item in stopwords_only["tools"]],
            [item["tool"] for item in unfiltered["tools"]],
        )

    def test_a_connected_uncatalogued_toolkit_is_discoverable_by_query(self):
        """The bug that made a connected LinkedIn look disconnected.

        The agent searches in plain language and does not know Composio's
        slugs. Search used to consult only the reviewed catalog unless the
        caller named a toolkit, so LinkedIn — connected, active, executable
        through the generated policy — returned nothing, and Saad reported
        the app was not connected.
        """
        self.fake.list_result = (
            200,
            {"items": [private_account("ca_li", DERIVED_A, toolkit={"slug": "linkedin"})]},
        )
        self.fake.toolkit_tools_result = (
            200,
            {"items": [
                {"slug": "LINKEDIN_CREATE_LINKED_IN_POST", "description": "Publish a post"},
                {"slug": "LINKEDIN_GET_MY_INFO", "description": "Read my profile"},
            ]},
        )
        status, payload = self.request("/v1/search", {"query": "linkedin"})
        self.assertEqual(status, 200)
        found = {item["tool"] for item in payload["tools"]}
        self.assertIn("LINKEDIN_CREATE_LINKED_IN_POST", found)
        self.assertIn("LINKEDIN_GET_MY_INFO", found)
        # Classified exactly as execution will: reads run, writes need a tap.
        decisions = {item["tool"]: item["decision"] for item in payload["tools"]}
        self.assertEqual(decisions["LINKEDIN_GET_MY_INFO"], "read")
        self.assertEqual(decisions["LINKEDIN_CREATE_LINKED_IN_POST"], "approval")

    def test_a_live_result_can_outrank_a_reviewed_one(self):
        """Ranking must span both sources, not run once per source.

        Ranking each block separately meant a live result could never beat a
        reviewed one however much better it matched: "post to linkedin" led
        with SLACK_CHAT_POST_MESSAGE, which matches one token, because the
        LinkedIn tools matching two were appended after the reviewed block had
        already been sorted.
        """
        self.fake.list_result = (
            200,
            {"items": [private_account("ca_li", DERIVED_A, toolkit={"slug": "linkedin"})]},
        )
        self.fake.toolkit_tools_result = (
            200,
            {"items": [{"slug": "LINKEDIN_CREATE_LINKED_IN_POST", "description": "Publish a post"}]},
        )
        status, payload = self.request("/v1/search", {"query": "post to linkedin"})
        self.assertEqual(status, 200)
        tools = [item["tool"] for item in payload["tools"]]
        self.assertEqual(tools[0], "LINKEDIN_CREATE_LINKED_IN_POST", tools[:4])

    def test_unscoped_search_never_reaches_a_toolkit_the_caller_lacks(self):
        """Scope stays the caller's own connections, not the whole catalog."""
        self.fake.list_result = (
            200,
            {"items": [private_account("ca_li", DERIVED_A, toolkit={"slug": "linkedin"})]},
        )
        self.request("/v1/search", {"query": "anything"})
        listed = [
            path for path in self.fake.paths() if path.startswith("/tools?")
        ]
        self.assertTrue(all("linkedin" in path for path in listed), listed)

    def test_unscoped_search_ignores_a_foreign_account(self):
        # Same rule as /v1/accounts: another user's row is never searched on
        # this caller's behalf, even though the query is already scoped.
        self.fake.list_result = (
            200,
            {"items": [private_account("ca_x", DERIVED_B, toolkit={"slug": "linkedin"})]},
        )
        self.request("/v1/search", {"query": "linkedin"})
        self.assertEqual(
            [path for path in self.fake.paths() if path.startswith("/tools?")], []
        )

    def test_unscoped_search_survives_an_accounts_lookup_failure(self):
        self.fake.list_result = broker.UpstreamUnreachableError("down")
        status, payload = self.request("/v1/search", {"query": "issue_comment"})
        self.assertEqual(status, 200)
        # The reviewed results still come back; only enrichment is lost.
        self.assertIn(
            "GITHUB_CREATE_AN_ISSUE_COMMENT",
            [item["tool"] for item in payload["tools"]],
        )

    def test_schema_refuses_blocked_tools(self):
        # Only an explicit block refuses now. An uncatalogued tool is readable,
        # because it is executable — see the next test.
        status, payload = self.request(
            "/v1/schema",
            {"toolkit": "github", "tool": "GITHUB_DELETE_A_REPOSITORY", "version": "v1"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "policy_refused"})
        self.assertEqual(self.fake.calls, [])

    def test_schema_is_readable_for_an_uncatalogued_tool(self):
        # search -> schema -> execute is the documented workflow; refusing the
        # schema for a tool that will execute would dead-end it at step two.
        status, _payload = self.request(
            "/v1/schema",
            {"toolkit": "github", "tool": "GITHUB_LIST_NOT_IN_CATALOG", "version": "v1"},
        )
        self.assertEqual(status, 200)

    def test_schema_is_cached_per_tool_version(self):
        body = {
            "toolkit": "github",
            "tool": "GITHUB_LIST_REPOSITORY_ISSUES",
            "version": "v1",
        }
        for _ in range(2):
            status, payload = self.request("/v1/schema", body)
            self.assertEqual(status, 200)
            self.assertEqual(payload["schema"]["slug"], "GITHUB_LIST_REPOSITORY_ISSUES")
        self.assertEqual(len(self.fake.calls), 1)


class KillSwitchTests(BrokerHttpTestCase):
    """No-redeploy incident controls (plan Task 14). One live server per test
    with a real file-backed loader — flipping the file must take effect on the
    NEXT request, without any restart."""

    def make_kill_switch_loader(self):
        self.kill_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.kill_dir.cleanup)
        self.kill_path = os.path.join(self.kill_dir.name, "kill-switch.json")
        self._kill_mtime_ns = 1_000_000_000
        return broker.CachedKillSwitchLoader(self.kill_path)

    def write_kill(self, payload):
        """Writes the kill file with a strictly increasing mtime so the
        mtime-cache always notices, even on filesystems with coarse stamps."""
        with open(self.kill_path, "w", encoding="utf-8") as handle:
            if isinstance(payload, str):
                handle.write(payload)
            else:
                json.dump(payload, handle)
        self._kill_mtime_ns += 1_000_000_000
        os.utime(self.kill_path, ns=(self._kill_mtime_ns, self._kill_mtime_ns))

    def test_absent_file_leaves_everything_enabled(self):
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])

    def test_global_disable_refuses_execute_with_503_and_audits_refused(self):
        self.write_kill({"global_disabled": True})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 503)
        self.assertEqual(payload, {"error": "kill_switch"})
        # Nothing may reach Composio while globally disabled.
        self.assertEqual(self.fake.calls, [])
        record = json.loads(self.audit_lines()[-1])
        self.assertEqual(record["outcome"], "refused")
        self.assertEqual(record["decision"], "kill_switch")
        self.assertEqual(record["kill_switch"], "global")

    def test_global_disable_also_gates_search_accounts_schema(self):
        self.write_kill({"global_disabled": True})
        for path in ("/v1/search", "/v1/accounts", "/v1/schema"):
            status, payload = self.request(path, {})
            self.assertEqual(status, 503, path)
            self.assertEqual(payload, {"error": "kill_switch"})
        self.assertEqual(self.fake.calls, [])

    def test_runtime_dimension_hits_only_that_runtime(self):
        self.write_kill({"runtimes": [RUNTIME_A]})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
        # Runtime B is unaffected.
        status, _ = self.request("/v1/search", {}, token=TOKEN_B)
        self.assertEqual(status, 200)

    def test_user_dimension_is_keyed_by_auth_uuid_not_derived_id(self):
        # The auth uuid disables user A (case-insensitively) ...
        self.write_kill({"users": [USER_A.upper()]})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
        record = json.loads(self.audit_lines()[-1])
        self.assertEqual(record["kill_switch"], "user")
        # ... and user B stays enabled.
        status, _ = self.request("/v1/search", {}, token=TOKEN_B)
        self.assertEqual(status, 200)
        # A derived cmp_p_ id is NOT a valid user entry: it is not an auth
        # uuid, so the file is malformed -> fail closed for everyone (never
        # silently ignored as "no such user").
        self.write_kill({"users": [DERIVED_A]})
        status, payload = self.request("/v1/search", {}, token=TOKEN_B)
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))

    def test_toolkit_dimension_refuses_before_upstream(self):
        self.write_kill({"toolkits": ["github"]})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
        self.assertEqual(self.fake.calls, [])
        record = json.loads(self.audit_lines()[-1])
        self.assertEqual(record["kill_switch"], "toolkit")

    def test_tool_dimension_refuses_only_the_named_tool(self):
        self.write_kill({"tools": ["github/GITHUB_LIST_REPOSITORY_ISSUES"]})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
        # A different read tool in the same toolkit still executes.
        status, payload = self.request(
            "/v1/execute",
            self.execute_body(tool="GITHUB_TINY_READ", arguments={"owner": "hawala"}),
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])

    def test_writes_disabled_refuses_approval_class_but_not_reads(self):
        self.write_kill({"writes_disabled": True})
        status, payload = self.request(
            "/v1/execute",
            self.execute_body(
                tool="GITHUB_CREATE_AN_ISSUE_COMMENT",
                arguments={"owner": "a", "repo": "b", "issue_number": 1, "body": "hi"},
                approval_proposal_id=APPROVAL_ID,
            ),
        )
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
        record = json.loads(self.audit_lines()[-1])
        self.assertEqual(record["kill_switch"], "writes")
        # Reads keep working while writes are frozen.
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])

    def test_writes_disabled_refuses_generated_writes_before_upstream(self):
        self.write_kill({"writes_disabled": True})
        for tool, version in (
            ("GITHUB_CREATE_SOME_UNREVIEWED_RESOURCE", "v1"),
            ("GITHUB_CREATE_AN_ISSUE_COMMENT", "unreviewed-version"),
        ):
            with self.subTest(tool=tool, version=version):
                status, payload = self.request(
                    "/v1/execute",
                    self.execute_body(
                        tool=tool, version=version, arguments={},
                        approval_proposal_id=APPROVAL_ID,
                    ),
                )
                self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
                self.assertEqual(self.fake.calls, [])
                record = json.loads(self.audit_lines()[-1])
                self.assertEqual(record["kill_switch"], "writes")
                self.assertEqual(record["outcome"], "refused")

    def test_writes_disabled_keeps_generated_reads_available(self):
        self.write_kill({"writes_disabled": True})
        status, payload = self.request(
            "/v1/execute",
            self.execute_body(tool="GITHUB_GET_SOME_UNREVIEWED_RESOURCE", arguments={}),
        )
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])

    def test_writes_disabled_refuses_draft_writes_before_upstream(self):
        self.state.catalog.append({
            "toolkit": "github", "tool": "GITHUB_CREATE_DRAFT", "version": "v1",
            "decision": "draft", "allowedArgs": [], "maxOutputBytes": 4096,
        })
        self.write_kill({"writes_disabled": True})
        status, payload = self.request(
            "/v1/execute", self.execute_body(tool="GITHUB_CREATE_DRAFT", arguments={}),
        )
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
        self.assertEqual(self.fake.calls, [])

    def test_malformed_file_fails_closed_for_everything(self):
        for bad in (
            "{not json",
            json.dumps(["global_disabled"]),
            json.dumps({"global_disabled": "yes"}),
            json.dumps({"toolkits": "github"}),
            json.dumps({"toolkit": ["github"]}),  # typo'd key
            json.dumps({"runtimes": ["not-a-uuid"]}),
        ):
            self.write_kill(bad)
            status, payload = self.request("/v1/execute", self.execute_body())
            self.assertEqual((status, payload), (503, {"error": "kill_switch"}), bad)
            status, payload = self.request("/v1/search", {}, token=TOKEN_B)
            self.assertEqual((status, payload), (503, {"error": "kill_switch"}), bad)

    def test_mtime_reload_flips_switches_without_restart(self):
        # Same server across all three phases — only the file changes.
        status, _ = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 200)
        self.write_kill({"global_disabled": True})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual((status, payload), (503, {"error": "kill_switch"}))
        self.write_kill({"global_disabled": False})
        status, payload = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])

    def test_malformed_then_fixed_recovers_via_mtime(self):
        self.write_kill("{broken")
        status, _ = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 503)
        self.write_kill({})  # empty object = everything enabled
        status, _ = self.request("/v1/execute", self.execute_body())
        self.assertEqual(status, 200)


class KillSwitchUnitTests(unittest.TestCase):
    def test_evaluation_order_is_global_runtime_user_toolkit_tool_writes(self):
        config = broker.parse_kill_switch(
            {
                "global_disabled": True,
                "runtimes": [RUNTIME_A],
                "users": [USER_A],
                "toolkits": ["github"],
                "tools": ["github/GITHUB_CREATE_AN_ISSUE_COMMENT"],
                "writes_disabled": True,
            }
        )
        kwargs = dict(
            runtime_id=RUNTIME_A,
            user_id=USER_A,
            toolkit="github",
            tool="GITHUB_CREATE_AN_ISSUE_COMMENT",
            is_write=True,
        )
        self.assertEqual(broker.evaluate_kill_switch(config, **kwargs), "global")
        config = dict(config, global_disabled=False)
        self.assertEqual(broker.evaluate_kill_switch(config, **kwargs), "runtime")
        config = dict(config, runtimes=frozenset())
        self.assertEqual(broker.evaluate_kill_switch(config, **kwargs), "user")
        config = dict(config, users=frozenset())
        self.assertEqual(broker.evaluate_kill_switch(config, **kwargs), "toolkit")
        config = dict(config, toolkits=frozenset())
        self.assertEqual(broker.evaluate_kill_switch(config, **kwargs), "tool")
        config = dict(config, tools=frozenset())
        self.assertEqual(broker.evaluate_kill_switch(config, **kwargs), "writes")
        config = dict(config, writes_disabled=False)
        self.assertIsNone(broker.evaluate_kill_switch(config, **kwargs))

    def test_empty_object_parses_to_permissive(self):
        config = broker.parse_kill_switch({})
        self.assertIsNone(
            broker.evaluate_kill_switch(
                config, runtime_id=RUNTIME_A, user_id=USER_A, toolkit="github"
            )
        )


class RegistryFileTests(unittest.TestCase):
    def write_registry(self, mode):
        directory = tempfile.mkdtemp()
        path = os.path.join(directory, "registry.json")
        with open(path, "w", encoding="utf-8") as handle:
            json.dump({"runtimes": {RUNTIME_A: {"token_sha256": sha256_hex(TOKEN_A), "user_id": USER_A}}}, handle)
        os.chmod(path, mode)
        return path

    def test_group_or_other_readable_registry_is_refused(self):
        for mode in (0o640, 0o604, 0o644, 0o660):
            path = self.write_registry(mode)
            with self.assertRaises(RuntimeError):
                broker.load_registry(path)

    def test_owner_only_registry_loads(self):
        path = self.write_registry(0o600)
        registry = broker.load_registry(path)
        self.assertEqual(
            registry[sha256_hex(TOKEN_A)],
            {"runtime_id": RUNTIME_A, "user_id": USER_A},
        )

    def test_malformed_registry_entries_are_refused(self):
        directory = tempfile.mkdtemp()
        path = os.path.join(directory, "registry.json")
        bad_payloads = [
            {},
            {"runtimes": {}},
            {"runtimes": {"not-a-uuid": {"token_sha256": sha256_hex(TOKEN_A), "user_id": USER_A}}},
            {"runtimes": {RUNTIME_A: {"token_sha256": "short", "user_id": USER_A}}},
            {"runtimes": {RUNTIME_A: {"token_sha256": sha256_hex(TOKEN_A), "user_id": "nope"}}},
        ]
        for payload in bad_payloads:
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(payload, handle)
            os.chmod(path, 0o600)
            with self.assertRaises(RuntimeError):
                broker.load_registry(path)


class IdentityParityTests(unittest.TestCase):
    def test_matches_typescript_vector_exactly(self):
        # Byte-for-byte parity with derivePersonalComposioUserId in
        # lib/composio/identity.ts (vector documented above).
        self.assertEqual(
            broker.derive_personal_composio_user_id(SALT_A, USER_A),
            TS_IDENTITY_VECTOR,
        )

    def test_uuid_case_variants_normalize(self):
        self.assertEqual(
            broker.derive_personal_composio_user_id(SALT_A, USER_A.upper()),
            TS_IDENTITY_VECTOR,
        )

    def test_distinct_users_distinct_ids(self):
        self.assertNotEqual(DERIVED_A, DERIVED_B)

    def test_rejects_short_salt_and_non_uuid(self):
        with self.assertRaises(ValueError):
            broker.derive_personal_composio_user_id("s" * 31, USER_A)
        for bad in ("", "admin@example.com", "' OR '1'='1", USER_A + "\n"):
            with self.assertRaises(ValueError):
                broker.derive_personal_composio_user_id(SALT_A, bad)


class PolicyJsonSourceOfTruthTests(unittest.TestCase):
    def test_repo_policy_json_is_valid_and_loadable(self):
        entries = broker.load_policy_catalog(str(REPO_POLICY_JSON))
        self.assertGreater(len(entries), 0)

    def test_every_decision_is_a_known_value(self):
        with open(REPO_POLICY_JSON, encoding="utf-8") as handle:
            payload = json.load(handle)
        for entry in payload["entries"]:
            self.assertIn(
                entry["decision"],
                ("read", "draft", "approval", "blocked"),
                f"{entry.get('tool')} has an unknown decision",
            )

    def test_approval_entries_have_approval_action(self):
        with open(REPO_POLICY_JSON, encoding="utf-8") as handle:
            payload = json.load(handle)
        for entry in payload["entries"]:
            if entry["decision"] == "approval":
                self.assertTrue(
                    entry.get("approvalAction"),
                    f"approval entry {entry.get('tool')} is missing approvalAction",
                )

    def test_catalog_validation_rejects_bad_decision(self):
        with self.assertRaises(RuntimeError):
            broker.validate_catalog(
                [
                    {
                        "toolkit": "github",
                        "tool": "X",
                        "version": "v1",
                        "decision": "yolo",
                        "maxOutputBytes": 10,
                    }
                ]
            )

    def test_catalog_validation_rejects_approval_without_action(self):
        with self.assertRaises(RuntimeError):
            broker.validate_catalog(
                [
                    {
                        "toolkit": "github",
                        "tool": "X",
                        "version": "v1",
                        "decision": "approval",
                        "maxOutputBytes": 10,
                    }
                ]
            )


if __name__ == "__main__":
    unittest.main()


class GeneratedPolicyTests(unittest.TestCase):
    """The broker is an independent enforcement point: its generated-policy
    behaviour must match lib/composio/policy.ts exactly, or a tool refused in
    the Hub could still execute here (or vice versa)."""

    def _evaluate(self, tool: str, catalog=None):
        return broker.evaluate_tool_policy(
            catalog if catalog is not None else [],
            "dropbox",
            tool,
            "v1",
            "ca_probe",
            {},
        )

    def test_uncatalogued_read_is_allowed(self) -> None:
        for tool in ("DROPBOX_LIST_FILES", "DROPBOX_GET_FILE", "DROPBOX_SEARCH_FILES"):
            self.assertEqual(self._evaluate(tool)["kind"], "allowed", tool)

    def test_uncatalogued_write_requires_approval(self) -> None:
        # The load-bearing half: an unreviewed write must reach the owner.
        for tool in ("DROPBOX_DELETE_FILE", "DROPBOX_UPLOAD_FILE", "DROPBOX_SHARE_FOLDER"):
            result = self._evaluate(tool)
            self.assertEqual(result["kind"], "approval_required", tool)
            self.assertTrue(result.get("approval_action"), tool)

    def test_unrecognised_verb_falls_through_to_approval(self) -> None:
        self.assertEqual(
            self._evaluate("DROPBOX_FROTZ_THE_WIDGET")["kind"], "approval_required"
        )

    def test_generated_entry_passes_arguments_through(self) -> None:
        result = broker.evaluate_tool_policy(
            [], "dropbox", "DROPBOX_LIST_FILES", "v1", "ca_probe", {"path": "/x", "limit": 5}
        )
        self.assertEqual(result["kind"], "allowed")
        self.assertEqual(result["bounded_args"], {"path": "/x", "limit": 5})

    def test_explicit_block_still_refuses(self) -> None:
        catalog = [{
            "toolkit": "dropbox", "tool": "DROPBOX_LIST_FILES", "version": "v1",
            "decision": "blocked", "maxOutputBytes": 1024,
            "argumentRules": {"allow": []},
        }]
        result = self._evaluate("DROPBOX_LIST_FILES", catalog)
        self.assertEqual(result, {"kind": "refused", "reason": "blocked"})

    def test_missing_account_still_refuses_before_anything_else(self) -> None:
        result = broker.evaluate_tool_policy([], "dropbox", "DROPBOX_LIST_FILES", "v1", "", {})
        self.assertEqual(result, {"kind": "refused", "reason": "account_required"})
