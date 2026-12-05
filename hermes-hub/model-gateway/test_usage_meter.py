from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import sqlite3
import tempfile
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).with_name("gateway.py")
SPEC = importlib.util.spec_from_file_location("model_gateway_usage", MODULE_PATH)
gateway = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(gateway)


class ExtractUsageTest(unittest.TestCase):
    def test_chat_completion_json_body(self) -> None:
        body = json.dumps({
            "model": "gpt-5.6-terra",
            "choices": [{"message": {"content": "never read"}}],
            "usage": {"prompt_tokens": 12, "completion_tokens": 34},
        }).encode()
        self.assertEqual(
            gateway.extract_usage(body, "application/json"),
            ("gpt-5.6-terra", 12, 34),
        )

    def test_responses_api_json_body_normalizes_input_output_keys(self) -> None:
        body = json.dumps({
            "model": "gpt-5.6-sol",
            "usage": {"input_tokens": 7, "output_tokens": 3},
        }).encode()
        self.assertEqual(
            gateway.extract_usage(body, "application/json; charset=utf-8"),
            ("gpt-5.6-sol", 7, 3),
        )

    def test_stream_takes_final_usage_chunk(self) -> None:
        tail = (
            b'data: {"model":"gpt-5.6-terra","choices":[{"delta":{"content":"hi"}}]}\n\n'
            b'data: {"model":"gpt-5.6-terra","choices":[],'
            b'"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\n'
            b"data: [DONE]\n\n"
        )
        self.assertEqual(
            gateway.extract_usage(tail, "text/event-stream"),
            ("gpt-5.6-terra", 100, 20),
        )

    def test_responses_stream_completed_envelope(self) -> None:
        tail = (
            b'data: {"type":"response.output_text.delta","delta":"x"}\n\n'
            b'data: {"type":"response.completed","response":{"model":"gpt-5.6-sol",'
            b'"usage":{"input_tokens":55,"output_tokens":9}}}\n\n'
        )
        self.assertEqual(
            gateway.extract_usage(tail, "text/event-stream"),
            ("gpt-5.6-sol", 55, 9),
        )

    def test_stream_with_truncated_first_line_still_finds_usage(self) -> None:
        # The tail buffer may begin mid-event; the damaged line is skipped.
        tail = (
            b'ent":"partial garbage"}]}\n\n'
            b'data: {"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\n'
        )
        self.assertEqual(gateway.extract_usage(tail, "text/event-stream"), (None, 1, 2))

    def test_unparseable_body_returns_none(self) -> None:
        self.assertIsNone(gateway.extract_usage(b"<html>upstream error</html>", "text/html"))
        self.assertIsNone(gateway.extract_usage(b"", "application/json"))
        self.assertIsNone(gateway.extract_usage(b"data: not json\n\n", "text/event-stream"))

    def test_boolean_token_counts_are_rejected(self) -> None:
        body = json.dumps({"usage": {"prompt_tokens": True, "completion_tokens": 4}}).encode()
        self.assertEqual(gateway.extract_usage(body, "application/json"), (None, None, 4))

    def test_request_model_fallback(self) -> None:
        self.assertEqual(
            gateway.request_model(json.dumps({"model": "gpt-5.5", "input": "x"}).encode()),
            "gpt-5.5",
        )
        self.assertIsNone(gateway.request_model(b"not json"))
        self.assertIsNone(gateway.request_model(None))
        self.assertIsNone(gateway.request_model(json.dumps({"model": ""}).encode()))


class UsageLedgerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.path = str(pathlib.Path(self.directory.name) / "ledger.db")

    def tearDown(self) -> None:
        self.directory.cleanup()

    def test_record_appends_row_without_content_columns(self) -> None:
        ledger = gateway.UsageLedger(self.path)
        ledger.record(
            ts=1_700_000_000.0,
            runtime_id="runtime-1",
            workspace_mode="company",
            provider="codex",
            model="gpt-5.6-terra",
            prompt_tokens=10,
            completion_tokens=5,
            latency_ms=1200,
            status=200,
            source="company",
        )
        ledger.record(
            ts=1_700_000_001.0,
            runtime_id="runtime-1",
            workspace_mode="company",
            provider="codex",
            model=None,
            prompt_tokens=None,
            completion_tokens=None,
            latency_ms=90,
            status=502,
            source="company",
        )
        with sqlite3.connect(self.path) as verify:
            columns = [row[1] for row in verify.execute("PRAGMA table_info(model_usage)")]
            rows = verify.execute(
                "SELECT runtime_id, model, prompt_tokens, completion_tokens, status"
                " FROM model_usage ORDER BY ts"
            ).fetchall()
        for forbidden in ("content", "message", "title", "body", "prompt_text"):
            self.assertNotIn(forbidden, columns)
        self.assertEqual(rows[0], ("runtime-1", "gpt-5.6-terra", 10, 5, 200))
        # Unparseable usage still counts the call, with null token counts.
        self.assertEqual(rows[1], ("runtime-1", None, None, None, 502))

    def test_ledger_uses_wal_journal_mode(self) -> None:
        ledger = gateway.UsageLedger(self.path)
        mode = ledger.connection.execute("PRAGMA journal_mode").fetchone()[0]
        self.assertEqual(mode.lower(), "wal")

    def test_from_environment_disabled_without_path(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(gateway.UsageLedger.from_environment())

    def test_from_environment_survives_unwritable_path(self) -> None:
        environment = {"MODEL_USAGE_LEDGER_PATH": "/nonexistent-dir/ledger.db"}
        with mock.patch.dict(os.environ, environment, clear=True):
            self.assertIsNone(gateway.UsageLedger.from_environment())

    def test_record_failure_never_raises(self) -> None:
        ledger = gateway.UsageLedger(self.path)
        ledger.connection.close()
        ledger.record(
            ts=0.0,
            runtime_id="runtime-1",
            workspace_mode="personal",
            provider="openai",
            model="gpt-5.5",
            prompt_tokens=1,
            completion_tokens=1,
            latency_ms=1,
            status=200,
            source="personal",
        )


if __name__ == "__main__":
    unittest.main()
