"""Executable contracts for the authenticated Hub release smoke."""

from __future__ import annotations

import importlib.util
import json
import pathlib
import sys
import unittest
from unittest import mock
import urllib.parse
import uuid


SCRIPT = pathlib.Path(__file__).with_name("smoke-test.py")
SPEC = importlib.util.spec_from_file_location("hermes_hub_smoke_test", SCRIPT)
if SPEC is None or SPEC.loader is None:  # pragma: no cover - import machinery guard
    raise RuntimeError("could not load smoke-test.py")
smoke = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = smoke
SPEC.loader.exec_module(smoke)


ORG_ID = "11111111-1111-4111-8111-111111111111"
USER_ID = "22222222-2222-4222-8222-222222222222"
COMMAND_ID = "33333333-3333-4333-8333-333333333333"
RECOVERY_PRINCIPAL = "fa3de24803a5d087c924d1eed29d5403b905065f011440ef5f1254c8cc16d82f"


class RecoveryIdentityTests(unittest.TestCase):
    def test_recovery_principal_matches_server_sha256_contract(self) -> None:
        self.assertEqual(
            smoke.chat_recovery_principal(ORG_ID, USER_ID),
            RECOVERY_PRINCIPAL,
        )

    def test_membership_request_is_scoped_to_authenticated_active_user(self) -> None:
        url = smoke.membership_url("https://project.supabase.co", USER_ID)
        parsed = urllib.parse.urlparse(url)
        query = urllib.parse.parse_qs(parsed.query)

        self.assertEqual(parsed.path, "/rest/v1/memberships")
        self.assertEqual(query["select"], ["organization_id,user_id"])
        self.assertEqual(query["status"], ["eq.active"])
        self.assertEqual(query["user_id"], [f"eq.{USER_ID}"])

    def test_active_membership_response_supplies_the_organization(self) -> None:
        with mock.patch.object(
            smoke,
            "checked_request_json",
            return_value=(200, [{"organization_id": ORG_ID, "user_id": USER_ID}]),
        ) as request:
            organization_id = smoke.resolve_active_organization(
                "https://project.supabase.co",
                USER_ID,
                {"Authorization": "private"},
            )

        self.assertEqual(organization_id, ORG_ID)
        self.assertEqual(request.call_args.kwargs["phase"], "membership")

    def test_ambiguous_membership_fails_instead_of_guessing_an_organization(self) -> None:
        rows = [
            {"organization_id": ORG_ID, "user_id": USER_ID},
            {"organization_id": "55555555-5555-4555-8555-555555555555", "user_id": USER_ID},
        ]
        with mock.patch.object(smoke, "checked_request_json", return_value=(200, rows)):
            with self.assertRaisesRegex(smoke.SmokeFailure, "membership_ambiguous"):
                smoke.resolve_active_organization(
                    "https://project.supabase.co",
                    USER_ID,
                    {"Authorization": "private"},
                )


class RequestConstructionTests(unittest.TestCase):
    def test_generated_command_id_is_a_v4_uuid(self) -> None:
        command_id = smoke.new_chat_command_id()

        parsed = uuid.UUID(command_id)
        self.assertEqual(parsed.version, 4)
        self.assertEqual(str(parsed), command_id)

    def test_chat_post_carries_exact_once_identity_fields(self) -> None:
        payload = smoke.build_chat_payload(
            command_id=COMMAND_ID,
            conversation_id="hub-smoke-personal",
            recovery_principal=RECOVERY_PRINCIPAL,
            workspace="personal",
            message="private probe",
        )
        request = smoke.build_chat_request(
            "http://127.0.0.1:3001",
            payload,
            "private-session-cookie",
        )
        encoded = json.loads(request.data)

        self.assertEqual(request.method, "POST")
        self.assertEqual(request.full_url, "http://127.0.0.1:3001/api/hermes/chat")
        self.assertEqual(request.get_header("Accept"), "text/event-stream")
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(encoded, {
            "attachments": [],
            "commandId": COMMAND_ID,
            "conversationId": "hub-smoke-personal",
            "goalMode": False,
            "message": "private probe",
            "recoveryPrincipal": RECOVERY_PRINCIPAL,
            "workspaceMode": "personal",
        })

    def test_command_get_reuses_exact_post_identity(self) -> None:
        url = smoke.command_status_url(
            "http://127.0.0.1:3001",
            command_id=COMMAND_ID,
            conversation_id="hub-smoke-personal",
            recovery_principal=RECOVERY_PRINCIPAL,
            workspace="personal",
        )
        parsed = urllib.parse.urlparse(url)
        query = urllib.parse.parse_qs(parsed.query)

        self.assertEqual(parsed.path, f"/api/hermes/chat/{COMMAND_ID}")
        self.assertEqual(query, {
            "conversation": ["hub-smoke-personal"],
            "principal": [RECOVERY_PRINCIPAL],
            "workspace": ["personal"],
        })

    def test_authoritative_poll_parses_the_response_for_that_exact_request(self) -> None:
        response = {
            "answer": "DIRECT_RUNTIME_OK",
            "commandId": COMMAND_ID,
            "state": "succeeded",
        }
        with mock.patch.object(
            smoke,
            "checked_request_json",
            return_value=(200, response),
        ) as request:
            result = smoke.wait_for_authoritative_command(
                "http://127.0.0.1:3001",
                command_id=COMMAND_ID,
                conversation_id="hub-smoke-personal",
                cookie="private-session-cookie",
                recovery_principal=RECOVERY_PRINCIPAL,
                workspace="personal",
                timeout_seconds=0,
            )

        self.assertEqual(result.classification, "succeeded")
        requested_url = request.call_args.args[0]
        self.assertIn(f"/api/hermes/chat/{COMMAND_ID}?", requested_url)
        self.assertEqual(request.call_args.kwargs["phase"], "command_status")


class StreamParsingTests(unittest.TestCase):
    def test_split_crlf_stream_requires_assistant_terminal_and_exact_reply(self) -> None:
        result = smoke.classify_chat_stream([
            b": keepalive\r\n\r\nevent: assistant.del",
            b"ta\r\ndata: {\"delta\":\"DIRECT_\"}\r\n\r\n",
            b"event: assistant.completed\r\ndata: {\"content\":\"DIRECT_RUNTIME_OK\"}",
        ])

        self.assertEqual(result.classification, "succeeded")
        self.assertTrue(result.terminal_seen)
        self.assertNotIn("answer", vars(result))
        self.assertNotIn("content", vars(result))

    def test_run_completed_without_assistant_terminal_is_incomplete(self) -> None:
        result = smoke.classify_chat_stream([
            b"event: run.completed\ndata: {\"completed\":true}\n\n",
        ])

        self.assertEqual(result.classification, "incomplete")
        self.assertFalse(result.terminal_seen)

    def test_failure_event_cannot_be_overwritten_by_late_completion(self) -> None:
        result = smoke.classify_chat_stream([
            b"event: run.failed\ndata: {\"message\":\"redacted\"}\n\n",
            b"event: assistant.completed\ndata: {\"content\":\"DIRECT_RUNTIME_OK\"}\n\n",
        ])

        self.assertEqual(result.classification, "uncertain")
        self.assertTrue(result.terminal_seen)

    def test_malformed_event_is_a_protocol_failure_without_echoing_payload(self) -> None:
        result = smoke.classify_chat_stream([
            b"event: assistant.completed\ndata: not-json\n\n",
        ])

        self.assertEqual(result.classification, "protocol_error")
        self.assertEqual(set(vars(result)), {"classification", "terminal_seen"})


class AuthoritativeStatusTests(unittest.TestCase):
    def test_success_requires_same_command_and_durable_exact_reply(self) -> None:
        result = smoke.classify_command_status(
            {
                "answer": "DIRECT_RUNTIME_OK",
                "commandId": COMMAND_ID,
                "reviewed": False,
                "state": "succeeded",
            },
            command_id=COMMAND_ID,
        )

        self.assertEqual(result, smoke.CommandStatusResult("succeeded", "succeeded"))
        self.assertNotIn("answer", vars(result))

    def test_uncertain_is_an_explicit_authoritative_failure(self) -> None:
        result = smoke.classify_command_status(
            {"commandId": COMMAND_ID, "state": "uncertain"},
            command_id=COMMAND_ID,
        )

        self.assertEqual(result, smoke.CommandStatusResult("uncertain", "uncertain"))

    def test_pending_status_is_not_treated_as_completion(self) -> None:
        for state in ("accepted", "running", "stopping"):
            with self.subTest(state=state):
                result = smoke.classify_command_status(
                    {"commandId": COMMAND_ID, "state": state},
                    command_id=COMMAND_ID,
                )
                self.assertEqual(result.classification, "pending")

    def test_missing_or_different_durable_answer_fails_closed(self) -> None:
        unavailable = smoke.classify_command_status(
            {"commandId": COMMAND_ID, "state": "succeeded"},
            command_id=COMMAND_ID,
        )
        mismatch = smoke.classify_command_status(
            {"answer": "different", "commandId": COMMAND_ID, "state": "succeeded"},
            command_id=COMMAND_ID,
        )

        self.assertEqual(unavailable.classification, "result_unavailable")
        self.assertEqual(mismatch.classification, "answer_mismatch")

    def test_response_for_another_command_is_rejected(self) -> None:
        result = smoke.classify_command_status(
            {
                "answer": "DIRECT_RUNTIME_OK",
                "commandId": "44444444-4444-4444-8444-444444444444",
                "state": "succeeded",
            },
            command_id=COMMAND_ID,
        )

        self.assertEqual(result.classification, "command_identity_mismatch")


class FailureClassificationTests(unittest.TestCase):
    def test_identity_and_uncertain_conflicts_have_distinct_categories(self) -> None:
        self.assertEqual(
            smoke.classify_http_failure(409, {"state": "identity_changed"}, "chat_admission"),
            "identity_changed",
        )
        self.assertEqual(
            smoke.classify_http_failure(409, {"state": "uncertain"}, "chat_admission"),
            "predecessor_uncertain",
        )

    def test_command_404_and_server_failure_are_not_success(self) -> None:
        self.assertEqual(
            smoke.classify_http_failure(404, {}, "command_status"),
            "command_missing",
        )
        self.assertEqual(
            smoke.classify_http_failure(503, {}, "command_status"),
            "service_unavailable",
        )

    def test_public_failure_result_contains_only_safe_metadata(self) -> None:
        failure = smoke.SmokeFailure(
            "identity_changed",
            "chat_admission",
            exit_code=3,
            http_status=409,
        )

        self.assertEqual(failure.public_result(), {
            "failure": "identity_changed",
            "http_status": 409,
            "phase": "chat_admission",
            "result": "failed",
        })


if __name__ == "__main__":
    unittest.main()
