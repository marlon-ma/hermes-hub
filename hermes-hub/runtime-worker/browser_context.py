"""Host-issued, short-lived browser execution identities.

Only the host synchronizer and registry sidecar can read the signing key. The
runtime receives a token for a profile, never the key or an arbitrary identity
claim that the model can supply as a tool argument.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import time
import uuid

CONTEXT_HEADER = "X-Hermes-Browser-Context"
CONTEXT_ENV = "HERMES_BROWSER_CONTEXT_TOKEN"
TOKEN_TTL = 172800
PROFILE_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def _validate(secret: str, runtime_id: str, profile: str) -> None:
    if len(secret) < 32 or not PROFILE_PATTERN.fullmatch(profile):
        raise ValueError("Invalid browser identity configuration")
    if str(uuid.UUID(runtime_id)) != runtime_id:
        raise ValueError("Invalid runtime identity")


def _encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def issue_context_token(secret: str, runtime_id: str, profile: str, *, now: float | None = None, ttl: int = TOKEN_TTL) -> str:
    _validate(secret, runtime_id, profile)
    issued = int(time.time() if now is None else now)
    if not 1 <= ttl <= TOKEN_TTL:
        raise ValueError("Invalid browser identity lifetime")
    body = _encode(json.dumps({"v": 1, "aud": "hermes-browser", "runtime": runtime_id,
                               "profile": profile, "iat": issued, "exp": issued + ttl},
                              sort_keys=True, separators=(",", ":")).encode())
    signature = _encode(hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest())
    return body + "." + signature


def verify_context_token(token: str, secret: str, runtime_id: str, *, now: float | None = None) -> str:
    try:
        if len(secret) < 32 or not isinstance(token, str) or len(token) > 2048:
            raise ValueError
        body, signature = token.split(".")
        expected = _encode(hmac.new(secret.encode(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(signature, expected):
            raise ValueError
        payload = json.loads(base64.b64decode(body + "=" * (-len(body) % 4), altchars=b"-_", validate=True))
        profile = payload["profile"]
        _validate(secret, runtime_id, profile)
        instant = int(time.time() if now is None else now)
        if payload.get("v") != 1 or payload.get("aud") != "hermes-browser" or payload.get("runtime") != runtime_id:
            raise ValueError
        issued, expires = payload["iat"], payload["exp"]
        if type(issued) is not int or type(expires) is not int or not issued <= instant < expires or not 0 < expires - issued <= TOKEN_TTL:
            raise ValueError
        return profile
    except (ValueError, TypeError, KeyError, AttributeError, json.JSONDecodeError) as error:
        raise ValueError("Invalid or expired browser execution context") from error


def context_key_path(runtime_id: str, runtime_root: Path) -> Path:
    if str(uuid.UUID(runtime_id)) != runtime_id:
        raise ValueError("Invalid runtime identity")
    return runtime_root / "secrets" / "browser-context" / runtime_id / "context.json"


def load_signing_key(path: Path) -> str:
    if path.is_symlink():
        raise ValueError("Browser signing key must not be a symlink")
    with path.open(encoding="utf-8") as handle:
        secret = json.load(handle).get("secret")
    if not isinstance(secret, str) or len(secret) < 32:
        raise ValueError("Invalid browser signing key")
    return secret


def ensure_signing_key(path: Path) -> str:
    if path.is_symlink():
        raise ValueError("Browser signing key must not be a symlink")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return load_signing_key(path)
    secret = secrets.token_hex(32)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        json.dump({"secret": secret}, handle, separators=(",", ":"))
        handle.flush()
        os.fsync(handle.fileno())
    return secret


def bootstrap_signing_keys(targets_path: Path, runtime_root: Path) -> int:
    """Prepare existing personal mounts as the host worker user before compose."""
    if not targets_path.exists():
        return 0  # Fresh host: provisioning creates its own first key.
    if targets_path.is_symlink() or not targets_path.is_file() or targets_path.stat().st_mode & 0o077:
        raise ValueError("Runtime targets must be a private regular file")
    targets = json.loads(targets_path.read_text(encoding="utf-8"))
    if not isinstance(targets, dict):
        raise ValueError("Runtime targets must be a mapping")
    count = 0
    for runtime_id, target in targets.items():
        if isinstance(target, dict) and target.get("workspace_mode") == "personal":
            ensure_signing_key(context_key_path(runtime_id, runtime_root))
            count += 1
    return count


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Prepare host-only browser signing keys; prints no credentials.")
    parser.add_argument("--bootstrap-targets", type=Path, required=True)
    parser.add_argument("--runtime-root", type=Path, required=True)
    args = parser.parse_args()
    count = bootstrap_signing_keys(args.bootstrap_targets, args.runtime_root)
    print(f"browser_context_keys_ready={count}")
