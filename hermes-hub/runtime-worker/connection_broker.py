#!/usr/bin/env python3
"""Loopback-only, authenticated bridge from Hub to one allowlisted Docker runtime."""

from __future__ import annotations

import hmac
import json
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock
from typing import Any

from hermes_runtime_worker import ConnectionFailure, HermesRuntime

MAX_BODY = 16 * 1024
TOKEN = os.environ.get("HERMES_CONNECTION_BROKER_TOKEN", "")
RUNTIME_ID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
PROFILE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
LIFECYCLE_ACTIONS = frozenset({"pause", "resume", "archive", "delete"})
LOCKS: dict[str, Lock] = {}

# Runtime allowlist cache. The previous import-time singleton meant newly
# provisioned runtimes 403'd until a broker restart; get_runtime() re-reads the
# targets file whenever its mtime/size changes. LOCKS stays module-global and
# keyed by runtime_id so per-runtime serialization survives reloads.
_RUNTIME_CACHE_LOCK = Lock()
_RUNTIME: HermesRuntime | None = None
_RUNTIME_STAMP: tuple[int, int] | None = None


def _targets_stamp() -> tuple[int, int] | None:
    path = os.environ.get("HERMES_RUNTIME_TARGETS_FILE", "")
    if not path:
        return None
    try:
        file_stat = os.stat(path)
    except OSError:
        return None
    return (file_stat.st_mtime_ns, file_stat.st_size)


def get_runtime() -> HermesRuntime:
    global _RUNTIME, _RUNTIME_STAMP
    with _RUNTIME_CACHE_LOCK:
        stamp = _targets_stamp()
        if _RUNTIME is not None and (stamp is None or stamp == _RUNTIME_STAMP):
            return _RUNTIME
        _RUNTIME = HermesRuntime()
        _RUNTIME_STAMP = stamp
        return _RUNTIME


class Handler(BaseHTTPRequestHandler):
    server_version = "HermesConnectionBroker/1"

    def log_message(self, _format: str, *_args: Any) -> None:
        # Request bodies can contain OAuth codes or provider tokens. Never log them.
        return

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self.send_json(200, {"ok": True})
        else:
            self.send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:
        if self.path not in {"/v1/connection", "/v1/runtime-control"}:
            self.send_json(404, {"error": "not_found"})
            return
        supplied = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        if not TOKEN or len(TOKEN) < 32 or not hmac.compare_digest(supplied, expected):
            self.send_json(401, {"error": "unauthorized"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self.send_json(413, {"error": "invalid_request"})
            return
        try:
            payload = json.loads(self.rfile.read(length))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self.send_json(400, {"error": "invalid_json"})
            return
        runtime_id = payload.get("runtime_id") if isinstance(payload, dict) else None
        if not isinstance(runtime_id, str) or not RUNTIME_ID.fullmatch(runtime_id):
            self.send_json(400, {"error": "invalid_runtime"})
            return
        try:
            runtime = get_runtime()
        except Exception:
            self.send_json(502, {"error": "runtime_targets_unavailable"})
            return
        if runtime_id not in runtime.runtime_ids:
            self.send_json(403, {"error": "runtime_not_allowed"})
            return
        if self.path == "/v1/runtime-control":
            action = payload.get("action")
            installation_id = payload.get("installation_id")
            profile = payload.get("profile")
            if (
                action not in LIFECYCLE_ACTIONS
                or not isinstance(installation_id, str)
                or not RUNTIME_ID.fullmatch(installation_id)
                or not isinstance(profile, str)
                or not PROFILE.fullmatch(profile)
            ):
                self.send_json(400, {"error": "invalid_runtime_control"})
                return
            job = {
                "action": action,
                "installation_id": installation_id,
                "profile": profile,
                "runtime_id": runtime_id,
            }
            try:
                with LOCKS.setdefault(runtime_id, Lock()):
                    result = runtime.run_lifecycle_control(job)
                self.send_json(200, {"result": result})
            except ConnectionFailure as error:
                self.send_json(422, {"error": error.code})
            except Exception:
                self.send_json(502, {"error": "runtime_control_failed"})
            return
        kind = payload.get("kind") if isinstance(payload, dict) else None
        if kind not in {"personal", "company"}:
            self.send_json(403, {"error": "runtime_not_allowed"})
            return
        # A personal-kind job must land on a personal-mode target and vice versa:
        # the shared bearer token must not be enough to point company operations
        # at a personal runtime (or the reverse).
        target = runtime.targets.get(runtime_id)
        if target is None or getattr(target, "workspace_mode", None) != kind:
            self.send_json(403, {"error": "workspace_mode_mismatch"})
            return
        job = {
            "runtime_id": runtime_id,
            "provider": payload.get("provider"),
            "operation": payload.get("operation"),
            "request": payload.get("request"),
        }
        try:
            with LOCKS.setdefault(runtime_id, Lock()):
                result = runtime.run_connection(job) if kind == "personal" else runtime.run_company_connection(job)
            self.send_json(200, {"result": result})
        except ConnectionFailure as error:
            self.send_json(422, {"error": error.code})
        except Exception:
            self.send_json(502, {"error": "connection_operation_failed"})


def main() -> None:
    if len(TOKEN) < 32:
        raise RuntimeError("HERMES_CONNECTION_BROKER_TOKEN must contain at least 32 characters")
    server = ThreadingHTTPServer(("127.0.0.1", 9121), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
