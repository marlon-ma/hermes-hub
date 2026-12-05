"""Tests for personal_composio_cli.py — the credential-free agent-facing CLI.

The gateway is faked via the injected opener (`cli._urlopen`); no network.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import unittest
import urllib.error
from unittest import mock

import personal_composio_cli as cli


PROPOSAL_ID = "12345678-1234-1234-1234-123456789abc"
SECRET = "runtime-token-that-must-never-leave-the-gateway-sidecar"


class FakeResponse:
    def __init__(self, payload: object) -> None:
        self.status = 200
        self._raw = json.dumps(payload).encode()

    def read(self, amt: int | None = None) -> bytes:
        return self._raw if amt is None else self._raw[:amt]

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *_exc: object) -> bool:
        return False


class FakeGateway:
    def __init__(self, result: object) -> None:
        self.result = result
        self.requests: list[object] = []

    def __call__(self, request, timeout=None):
        self.requests.append(request)
        if isinstance(self.result, Exception):
            raise self.result
        return FakeResponse(self.result)


def http_error(status: int, payload: dict) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        "http://personal-tool-gateway:8788/v1/composio/execute",
        status,
        "error",
        None,
        io.BytesIO(json.dumps(payload).encode()),
    )


class CliTestCase(unittest.TestCase):
    def run_cli(self, argv: list[str], fake: FakeGateway) -> tuple[int, str, str]:
        stdout, stderr = io.StringIO(), io.StringIO()
        with mock.patch.object(cli, "_urlopen", fake):
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = cli.main(argv)
        return code, stdout.getvalue(), stderr.getvalue()

    EXECUTE = [
        "execute",
        "--toolkit", "github",
        "--tool", "GITHUB_CREATE_AN_ISSUE_COMMENT",
        "--version", "v1",
        "--account", "ca_alpha",
        "--args-json", '{"owner": "hawala", "repo": "hermes", "issue_number": 7, "body": "hi"}',
    ]


class ArgumentTests(CliTestCase):
    def test_missing_subcommand_arguments_exit_2(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                cli.main(["execute", "--toolkit", "github"])
        self.assertEqual(raised.exception.code, 2)

    def test_unknown_subcommand_exits_2(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                cli.main(["proxy"])
        self.assertEqual(raised.exception.code, 2)

    def test_args_json_must_be_a_json_object(self) -> None:
        fake = FakeGateway({})
        code, _out, err = self.run_cli(
            ["execute", "--toolkit", "g", "--tool", "T", "--version", "v1",
             "--account", "ca", "--args-json", "[1,2]"],
            fake,
        )
        self.assertEqual(code, 2)
        self.assertIn("JSON object", err)
        self.assertEqual(fake.requests, [])

    def test_execute_builds_the_gateway_body(self) -> None:
        fake = FakeGateway({"successful": True, "data": {}})
        code, _out, _err = self.run_cli([*self.EXECUTE, "--proposal", PROPOSAL_ID], fake)
        self.assertEqual(code, 0)
        request = fake.requests[0]
        self.assertTrue(request.full_url.endswith("/v1/composio/execute"))
        body = json.loads(request.data)
        self.assertEqual(body["toolkit"], "github")
        self.assertEqual(body["connected_account_id"], "ca_alpha")
        self.assertEqual(body["arguments"]["issue_number"], 7)
        self.assertEqual(body["proposal_id"], PROPOSAL_ID)

    def test_search_and_accounts_bodies_are_minimal(self) -> None:
        fake = FakeGateway({"tools": []})
        self.run_cli(["search", "--query", "issues"], fake)
        self.assertEqual(json.loads(fake.requests[0].data), {"query": "issues"})
        fake = FakeGateway({"accounts": []})
        self.run_cli(["accounts"], fake)
        self.assertEqual(json.loads(fake.requests[0].data), {})


class ExitCodeTests(CliTestCase):
    def test_success_exits_0_and_prints_json(self) -> None:
        fake = FakeGateway({"successful": True, "data": {"issue": 7}})
        code, out, _err = self.run_cli(self.EXECUTE, fake)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["data"]["issue"], 7)

    def test_approval_required_exits_3_and_prints_the_proposal_id(self) -> None:
        fake = FakeGateway(http_error(409, {
            "error": "approval_required",
            "message": "Waiting for a one-tap approval.",
            "proposal_id": PROPOSAL_ID,
        }))
        code, out, err = self.run_cli(self.EXECUTE, fake)
        self.assertEqual(code, 3)
        self.assertEqual(json.loads(out), {"status": "approval_required", "proposal_id": PROPOSAL_ID})
        self.assertEqual(err, "")
        self.assertEqual(json.loads(err + out)["proposal_id"], PROPOSAL_ID)

    def test_approval_pending_exits_3(self) -> None:
        fake = FakeGateway(http_error(409, {"error": "approval_pending", "message": "Still waiting."}))
        code, _out, _err = self.run_cli([*self.EXECUTE, "--proposal", PROPOSAL_ID], fake)
        self.assertEqual(code, 3)

    def test_denied_mismatch_expired_and_refusals_exit_1(self) -> None:
        for error_code, status in (
            ("approval_denied", 403),
            ("approval_mismatch", 409),
            ("approval_expired", 410),
            ("account_ownership_mismatch", 403),
            ("composio_disabled", 503),
        ):
            fake = FakeGateway(http_error(status, {"error": error_code}))
            code, _out, _err = self.run_cli(self.EXECUTE, fake)
            self.assertEqual(code, 1, error_code)

    def test_unreachable_gateway_exits_1(self) -> None:
        fake = FakeGateway(urllib.error.URLError(OSError("refused")))
        code, _out, err = self.run_cli(["search"], fake)
        self.assertEqual(code, 1)
        self.assertIn("unavailable", err)


class HygieneTests(CliTestCase):
    def test_no_secret_ever_leaves_the_cli(self) -> None:
        # Even with the sidecar token somehow present in the environment, the
        # CLI must not read it: no Authorization header, no token in the body,
        # no token on stdout.
        fake = FakeGateway({"tools": []})
        with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_RUNTIME_TOKEN": SECRET}):
            code, out, _err = self.run_cli(["search", "--query", "x"], fake)
        self.assertEqual(code, 0)
        request = fake.requests[0]
        headers = dict(request.header_items())
        self.assertNotIn("Authorization", headers)
        self.assertNotIn(SECRET, request.data.decode())
        self.assertNotIn(SECRET, out)

    def test_source_never_references_the_runtime_token(self) -> None:
        import pathlib

        source = pathlib.Path(cli.__file__).read_text(encoding="utf-8")
        self.assertNotIn("HERMES_COMPOSIO_RUNTIME_TOKEN", source)
        self.assertNotIn("COMPOSIO_PERSONAL_API_KEY", source)

    def test_output_is_bounded(self) -> None:
        fake = FakeGateway({"data": "x" * (cli.OUTPUT_LIMIT_CHARS + 10_000)})
        code, out, _err = self.run_cli(["search"], fake)
        self.assertEqual(code, 0)
        self.assertLessEqual(len(out), cli.OUTPUT_LIMIT_CHARS + 100)
        self.assertTrue(json.loads(out)["truncated"])


if __name__ == "__main__":
    unittest.main()
