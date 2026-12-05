"""Stdlib-only Sentry reporter for the host-side workers.

The PyYAML-only dependency rule forbids sentry-sdk, and the trust design
forbids anything that could ship job or message content to a third party. So
this module POSTs a minimal Sentry store-API event built from the exception
class, a sanitized message, and traceback frames (module/file/function/line —
no locals, no variables) via urllib. ~60 lines of transport, zero deps.

Env-gated no-op: without SENTRY_DSN_WORKER, capture_exception() returns
immediately. Release/environment come from HERMES_RELEASE / SENTRY_ENVIRONMENT
when present. Every failure inside the reporter is swallowed — observability
must never take the worker down.

Intended hook (worker main is frozen; see .sweep/wiring/infra.md): call
``capture_exception(error, context={"code": <ops code>})`` from the same
except-blocks that call ops_notify()/sanitize_detail() in
hermes_runtime_worker.py, and from new worker modules' top-level loops.
"""

from __future__ import annotations

import json
import os
import re
import traceback
import urllib.request
import uuid
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlsplit

MAX_VALUE_LENGTH = 250
MAX_FRAMES = 50
_TIMEOUT_SECONDS = 3


def _sanitize(value: Any) -> str:
    """Printable ASCII, capped — the same discipline as sanitize_detail()."""
    return re.sub(r"[^\x20-\x7e]", "?", str(value))[:MAX_VALUE_LENGTH]


def parse_dsn(raw: str | None) -> dict[str, str] | None:
    """Split a Sentry DSN into the store endpoint URL and the public key."""
    if not raw:
        return None
    try:
        parts = urlsplit(raw.strip())
    except ValueError:
        return None
    project_id = (parts.path or "").strip("/")
    if not parts.scheme or not parts.hostname or not parts.username or not project_id:
        return None
    host = parts.hostname if parts.port is None else f"{parts.hostname}:{parts.port}"
    return {
        "store_url": f"{parts.scheme}://{host}/api/{project_id}/store/",
        "public_key": parts.username,
    }


def build_event(
    error: BaseException,
    *,
    context: dict[str, str] | None = None,
    server_name: str = "hermes-runtime-worker",
) -> dict[str, Any]:
    """A Sentry event with class, sanitized message and locals-free frames."""
    frames = []
    for frame in traceback.extract_tb(error.__traceback__)[-MAX_FRAMES:]:
        frames.append(
            {
                "filename": _sanitize(os.path.basename(frame.filename)),
                "function": _sanitize(frame.name),
                "lineno": frame.lineno,
            }
        )
    tags = {_sanitize(key): _sanitize(value) for key, value in (context or {}).items()}
    return {
        "event_id": uuid.uuid4().hex,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "platform": "python",
        "level": "error",
        "release": os.environ.get("HERMES_RELEASE") or None,
        "environment": os.environ.get("SENTRY_ENVIRONMENT", "production"),
        "server_name": server_name,
        "tags": tags,
        "exception": {
            "values": [
                {
                    "type": _sanitize(type(error).__name__),
                    "value": _sanitize(error),
                    "stacktrace": {"frames": frames},
                }
            ]
        },
    }


def capture_exception(
    error: BaseException,
    *,
    context: dict[str, str] | None = None,
    server_name: str = "hermes-runtime-worker",
) -> bool:
    """Best-effort send. Returns True when an event was posted, False when the
    reporter is disabled or delivery failed. Never raises."""
    try:
        dsn = parse_dsn(os.environ.get("SENTRY_DSN_WORKER"))
        if dsn is None:
            return False
        payload = json.dumps(build_event(error, context=context, server_name=server_name)).encode()
        request = urllib.request.Request(
            dsn["store_url"],
            data=payload,
            headers={
                "Content-Type": "application/json",
                "X-Sentry-Auth": (
                    "Sentry sentry_version=7, sentry_client=hermes-runtime-worker/1.0, "
                    f"sentry_key={dsn['public_key']}"
                ),
            },
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=_TIMEOUT_SECONDS):
            return True
    except Exception:  # noqa: BLE001 - the reporter must be un-crashable
        return False
