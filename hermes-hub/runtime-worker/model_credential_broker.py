#!/usr/bin/env python3
"""Loopback-only custody service for bring-your-own-model API keys.

Sibling of connection_broker.py: same bearer-token + loopback posture, same
never-log-bodies rule. The Hub's /api/model-connections route POSTs a pasted
provider key here; the broker validates it against the provider with a
zero-cost call, stores it under the service user, and returns an opaque
reference plus display metadata. The key itself never lands in Supabase, chat,
or agent context — model_connections rows only ever hold the reference.

At-rest posture: per-user files, directories 0700, files 0600, owned by the
broker's service user. This matches the custody bar of the existing Google
token files (/opt/data/google_token.json, plaintext 0600 behind process
identity). The audit spec asked for age/NaCl encryption; that needs a
dependency this repo does not allow (stdlib + PyYAML only), and hand-rolled
crypto would be worse than honest file permissions — recorded as a deliberate
deviation in .sweep/status/connectors.json.

Endpoints (Authorization: Bearer <HERMES_MODEL_CREDENTIAL_BROKER_TOKEN>):
  POST   /v1/credentials                    validate + store, -> reference
  GET    /v1/credentials/<reference>        resolve (for the model gateway)
  POST   /v1/credentials/<reference>/validate  re-check against the provider
  DELETE /v1/credentials/<reference>        remove the stored key
  GET    /healthz                           unauthenticated liveness
"""

from __future__ import annotations

import hmac
import json
import os
import re
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

MAX_BODY = 16 * 1024
TOKEN = os.environ.get("HERMES_MODEL_CREDENTIAL_BROKER_TOKEN", "")
STORE_ROOT = Path(
    os.environ.get(
        "HERMES_MODEL_CREDENTIAL_STORE",
        os.path.expanduser("~/.config/hermes-hub/model-credentials"),
    )
)

UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I
)
CREDENTIAL_PATTERN = re.compile(r"^\S{20,4096}$")
PROVIDERS = ("anthropic", "deepseek", "google", "openai", "openrouter")

# Ballpark per-provider defaults, aligned with the "Supported" strip in
# model-sponsorship-settings.tsx. Prices/ids as of 2026-08-07 — revisit when
# the supported list changes.
DEFAULT_MODELS = {
    "anthropic": "claude-sonnet-5",
    "deepseek": "deepseek-v4-flash",
    "google": "gemini-2.5-flash",
    "openai": "gpt-5.4",
    "openrouter": "openrouter/auto",
}

USER_AGENT = "hawala-hermes-model-credential-broker/1"


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def account_hint(credential: str) -> str:
    """'sk-…4f2a' style: enough to recognize the key, never enough to use it."""
    if len(credential) < 12:
        return "stored key"
    return f"{credential[:3]}…{credential[-4:]}"


def _probe(request: urllib.request.Request) -> int:
    """HTTP status of a zero-cost provider call; raises only on network failure."""
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def _validate_openai(credential: str) -> int:
    return _probe(urllib.request.Request(
        "https://api.openai.com/v1/models",
        headers={"Authorization": f"Bearer {credential}", "User-Agent": USER_AGENT},
    ))


def _validate_deepseek(credential: str) -> int:
    # OpenAI-wire compatible, so same bearer shape as _validate_openai. The
    # /v1 prefix is what the shipped BYO-key path probed against a real key.
    return _probe(urllib.request.Request(
        "https://api.deepseek.com/v1/models",
        headers={"Authorization": f"Bearer {credential}", "User-Agent": USER_AGENT},
    ))


def _validate_anthropic(credential: str) -> int:
    return _probe(urllib.request.Request(
        "https://api.anthropic.com/v1/models",
        headers={
            "x-api-key": credential,
            "anthropic-version": "2023-06-01",
            "User-Agent": USER_AGENT,
        },
    ))


def _validate_google(credential: str) -> int:
    # Key travels in a header, not the query string, so it can never end up in
    # an access log.
    return _probe(urllib.request.Request(
        "https://generativelanguage.googleapis.com/v1beta/models",
        headers={"x-goog-api-key": credential, "User-Agent": USER_AGENT},
    ))


def _validate_openrouter(credential: str) -> int:
    return _probe(urllib.request.Request(
        "https://openrouter.ai/api/v1/key",
        headers={"Authorization": f"Bearer {credential}", "User-Agent": USER_AGENT},
    ))


VALIDATORS: dict[str, Callable[[str], int]] = {
    "anthropic": _validate_anthropic,
    "deepseek": _validate_deepseek,
    "google": _validate_google,
    "openai": _validate_openai,
    "openrouter": _validate_openrouter,
}


def validate_credential(provider: str, credential: str) -> str:
    """'valid' | 'rejected' | 'unreachable'."""
    try:
        status = VALIDATORS[provider](credential)
    except Exception:
        return "unreachable"
    if status == 200:
        return "valid"
    if status in (400, 401, 403):
        return "rejected"
    return "unreachable"


def credential_path(user_id: str, provider: str) -> Path:
    return STORE_ROOT / user_id.lower() / f"{provider}.json"


def write_credential(payload: dict[str, Any]) -> None:
    path = credential_path(payload["user_id"], payload["provider"])
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    try:
        os.chmod(STORE_ROOT, 0o700)
    except OSError:
        pass
    temporary = path.with_suffix(".tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, separators=(",", ":"), sort_keys=True)
    os.replace(temporary, path)
    os.chmod(path, 0o600)


def find_by_reference(reference: str) -> tuple[Path, dict[str, Any]] | None:
    """Pilot-scale resolve: scan the store for the matching broker reference."""
    if not STORE_ROOT.is_dir():
        return None
    for user_dir in sorted(STORE_ROOT.iterdir()):
        if not user_dir.is_dir():
            continue
        for candidate in sorted(user_dir.glob("*.json")):
            try:
                payload = json.loads(candidate.read_text(encoding="utf-8"))
            except (ValueError, OSError):
                continue
            if isinstance(payload, dict) and payload.get("broker_reference") == reference:
                return candidate, payload
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "HermesModelCredentialBroker/1"

    def log_message(self, _format: str, *_args: Any) -> None:
        # Request bodies and stored files contain provider API keys. Never log.
        return

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self) -> bool:
        supplied = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        return bool(TOKEN) and len(TOKEN) >= 32 and hmac.compare_digest(supplied, expected)

    def reference_from_path(self, suffix: str = "") -> str | None:
        prefix = "/v1/credentials/"
        if not self.path.startswith(prefix) or not self.path.endswith(suffix):
            return None
        reference = self.path[len(prefix):len(self.path) - len(suffix)] if suffix else self.path[len(prefix):]
        return reference if UUID_PATTERN.fullmatch(reference) else None

    def read_body(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None
        if length <= 0 or length > MAX_BODY:
            return None
        try:
            payload = json.loads(self.rfile.read(length))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        return payload if isinstance(payload, dict) else None

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            self.send_json(200, {"ok": True})
            return
        if not self.authorized():
            self.send_json(401, {"error": "unauthorized"})
            return
        reference = self.reference_from_path()
        if reference is None:
            self.send_json(404, {"error": "not_found"})
            return
        found = find_by_reference(reference)
        if found is None:
            self.send_json(404, {"error": "credential_not_found"})
            return
        _path, payload = found
        # Full resolve — the model gateway needs the key to authenticate the
        # upstream request. This is the only endpoint that returns it.
        self.send_json(200, {
            "provider": payload.get("provider"),
            "credential": payload.get("credential"),
            "defaultModel": payload.get("default_model"),
            "organizationId": payload.get("organization_id"),
            "userId": payload.get("user_id"),
        })

    def do_DELETE(self) -> None:  # noqa: N802
        if not self.authorized():
            self.send_json(401, {"error": "unauthorized"})
            return
        reference = self.reference_from_path()
        if reference is None:
            self.send_json(404, {"error": "not_found"})
            return
        found = find_by_reference(reference)
        if found is None:
            self.send_json(404, {"error": "credential_not_found"})
            return
        path, _payload = found
        path.unlink(missing_ok=True)
        self.send_json(200, {"removed": True})

    def do_POST(self) -> None:  # noqa: N802
        if not self.authorized():
            self.send_json(401, {"error": "unauthorized"})
            return
        if self.path == "/v1/credentials":
            self.handle_store()
            return
        reference = self.reference_from_path("/validate")
        if reference is not None:
            self.handle_revalidate(reference)
            return
        self.send_json(404, {"error": "not_found"})

    def handle_store(self) -> None:
        body = self.read_body()
        if body is None:
            self.send_json(400, {"error": "invalid_request"})
            return
        provider = body.get("provider")
        credential = body.get("credential")
        user_id = body.get("userId")
        organization_id = body.get("organizationId")
        if (
            provider not in PROVIDERS
            or not isinstance(credential, str)
            or not CREDENTIAL_PATTERN.fullmatch(credential)
            or not isinstance(user_id, str)
            or not UUID_PATTERN.fullmatch(user_id)
            or not isinstance(organization_id, str)
            or not UUID_PATTERN.fullmatch(organization_id)
        ):
            self.send_json(400, {"error": "invalid_request"})
            return
        verdict = validate_credential(provider, credential)
        if verdict == "rejected":
            self.send_json(502, {"error": "credential_rejected"})
            return
        if verdict == "unreachable":
            self.send_json(503, {"error": "provider_unreachable"})
            return
        # One stored key per (user, provider): a re-paste replaces the old key
        # but keeps its reference stable so existing model_connections rows
        # (unique on user/provider/reference) keep pointing at live custody.
        existing = None
        path = credential_path(user_id, provider)
        try:
            candidate = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(candidate, dict) and isinstance(candidate.get("broker_reference"), str):
                existing = candidate
        except (FileNotFoundError, ValueError, OSError):
            pass
        reference = existing["broker_reference"] if existing else str(uuid.uuid4())
        write_credential({
            "account_hint": account_hint(credential),
            "broker_reference": reference,
            "created_at": existing.get("created_at") if existing else utc_now_iso(),
            "credential": credential,
            "default_model": DEFAULT_MODELS[provider],
            "organization_id": organization_id.lower(),
            "provider": provider,
            "updated_at": utc_now_iso(),
            "user_id": user_id.lower(),
        })
        self.send_json(201, {
            "accountHint": account_hint(credential),
            "brokerReference": reference,
            "defaultModel": DEFAULT_MODELS[provider],
        })

    def handle_revalidate(self, reference: str) -> None:
        found = find_by_reference(reference)
        if found is None:
            self.send_json(404, {"error": "credential_not_found"})
            return
        _path, payload = found
        provider = str(payload.get("provider") or "")
        credential = str(payload.get("credential") or "")
        if provider not in PROVIDERS or not credential:
            self.send_json(502, {"error": "credential_rejected"})
            return
        verdict = validate_credential(provider, credential)
        if verdict == "valid":
            self.send_json(200, {"ok": True, "accountHint": payload.get("account_hint")})
        elif verdict == "rejected":
            self.send_json(502, {"error": "credential_rejected"})
        else:
            self.send_json(503, {"error": "provider_unreachable"})


def main() -> None:
    if len(TOKEN) < 32:
        raise RuntimeError("HERMES_MODEL_CREDENTIAL_BROKER_TOKEN must contain at least 32 characters")
    port = int(os.environ.get("HERMES_MODEL_CREDENTIAL_BROKER_PORT", "9131"))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
