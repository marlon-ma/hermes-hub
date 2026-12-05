"""Exercise the real HTTP response reader without calling a model provider."""

from __future__ import annotations

import http.client
import importlib.util
import io
import json
import os
import pathlib
import socket
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest import mock


SPEC = importlib.util.spec_from_file_location(
    "model_gateway_streaming", pathlib.Path(__file__).with_name("gateway.py")
)
gateway = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(gateway)


class StreamingRelayTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = pathlib.Path(directory.name)
        routes = root / "routes.json"
        routes.write_text(json.dumps({"token_hashes": {
            gateway.token_digest("runtime-token"): {
                "runtime_id": "runtime-1",
                "workspace_mode": "company",
                "model_source": "company",
            },
        }}))
        routes.chmod(0o600)
        with mock.patch.dict(os.environ, {
            "COMPANY_OPENAI_API_KEY": "test-key",
            "COMPANY_OPENAI_BASE_URL": "https://api.openai.com/v1",
            "MODEL_GATEWAY_ROUTES_FILE": str(routes),
        }, clear=True):
            self.config = gateway.GatewayConfig()
        self.ledger = gateway.UsageLedger(str(root / "usage.db"))
        self.addCleanup(self.ledger.connection.close)

    def relay(self, handler_class, *, content_type, first, tail, chunked, disconnect=False):
        # Withhold the final bytes until the client has received the first
        # event. A reader that waits for 64 KiB/EOF cannot pass this barrier.
        client, provider = socket.socketpair()
        self.addCleanup(client.close)
        self.addCleanup(provider.close)
        client.settimeout(3)
        framing = (
            b"Transfer-Encoding: chunked\r\n"
            if chunked else f"Content-Length: {len(first) + len(tail)}\r\n".encode()
        )

        def encode_chunk(data):
            return f"{len(data):x}\r\n".encode() + data + b"\r\n" if chunked else data

        provider.sendall(
            b"HTTP/1.1 200 OK\r\nContent-Type: " + content_type.encode()
            + b"\r\n" + framing + b"\r\n" + encode_chunk(first)
        )
        upstream = http.client.HTTPResponse(client)
        upstream.begin()
        self.addCleanup(upstream.close)
        flushed = threading.Event()

        class ClientOutput(io.BytesIO):
            def write(self, data):
                if disconnect:
                    raise BrokenPipeError("test client disconnected")
                return super().write(data)

            def flush(self):
                super().flush()
                if first in self.getvalue():
                    flushed.set()

        handler = handler_class.__new__(handler_class)
        handler.command = "POST"
        handler.path = "/v1/responses"
        handler.headers = {"Authorization": "Bearer runtime-token", "Content-Length": "0"}
        handler.rfile = io.BytesIO()
        handler.wfile = ClientOutput()
        handler.send_response = mock.Mock()
        handler.send_header = mock.Mock()
        handler.end_headers = mock.Mock()
        connection = mock.Mock()
        connection.getresponse.return_value = upstream
        connection.close.side_effect = upstream.close
        errors = []

        def proxy():
            try:
                handler.proxy()
            except BaseException as error:
                errors.append(error)

        broker = SimpleNamespace(
            shared_token="runtime-token",
            upstream_host="api.openai.com",
            upstream_base="/v1",
            upstream_headers=lambda: {"Authorization": "Bearer test-key"},
        )
        with mock.patch.object(gateway, "CONFIG", self.config, create=True), \
             mock.patch.object(gateway, "BROKER_CONFIG", broker, create=True), \
             mock.patch.object(gateway, "LEDGER", self.ledger), \
             mock.patch.object(gateway.http.client, "HTTPSConnection", return_value=connection), \
             mock.patch.object(gateway, "audit"):
            worker = threading.Thread(target=proxy)
            worker.start()
            try:
                if not disconnect:
                    self.assertTrue(flushed.wait(1), "First bytes must reach the client before the response ends")
                    self.assertEqual(handler.wfile.getvalue(), first)
            finally:
                provider.sendall(encode_chunk(tail) + (b"0\r\n\r\n" if chunked else b""))
                worker.join(4)
            self.assertFalse(worker.is_alive(), "Relay must finish after upstream EOF")
        self.assertEqual(errors, [])
        connection.close.assert_called_once()
        if disconnect:
            self.assertTrue(handler.close_connection)
        else:
            self.assertEqual(handler.wfile.getvalue(), first + tail)
        return handler

    def test_sse_reaches_client_before_completion_through_both_relays(self) -> None:
        first = b'data: {"type":"response.output_text.delta","delta":"hello"}\n\n'
        tail = (
            b'data: {"type":"response.completed","response":{"model":"test-model",'
            b'"usage":{"input_tokens":12,"output_tokens":3}}}\n\n'
            b'data: [DONE]\n\n'
        )
        for handler_class in (gateway.ModelGatewayHandler, gateway.CodexBrokerHandler):
            for chunked in (True, False):
                with self.subTest(handler=handler_class.__name__, chunked=chunked):
                    self.relay(handler_class, content_type="text/event-stream", first=first, tail=tail, chunked=chunked)
        rows = self.ledger.connection.execute(
            "SELECT model, prompt_tokens, completion_tokens, status FROM model_usage"
        ).fetchall()
        self.assertEqual(rows, [("test-model", 12, 3, 200)] * 2)

    def test_json_response_body_and_usage_survive_incremental_reads(self) -> None:
        first = b'{"padding":"'
        tail = b'x' * (64 * 1024) + b'","model":"test-model","usage":{"input_tokens":8,"output_tokens":2}}'
        for handler_class in (gateway.ModelGatewayHandler, gateway.CodexBrokerHandler):
            with self.subTest(handler=handler_class.__name__):
                self.relay(handler_class, content_type="application/json", first=first, tail=tail, chunked=False)
        row = self.ledger.connection.execute(
            "SELECT model, prompt_tokens, completion_tokens FROM model_usage"
        ).fetchone()
        self.assertEqual(row, ("test-model", 8, 2))

    def test_client_disconnect_closes_both_upstream_connections(self) -> None:
        for handler_class in (gateway.ModelGatewayHandler, gateway.CodexBrokerHandler):
            with self.subTest(handler=handler_class.__name__):
                self.relay(
                    handler_class, content_type="text/event-stream",
                    first=b'data: first\n\n', tail=b'data: [DONE]\n\n', chunked=True,
                    disconnect=True,
                )


if __name__ == "__main__":
    unittest.main()
