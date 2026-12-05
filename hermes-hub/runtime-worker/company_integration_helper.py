#!/usr/bin/env python3
"""Whitelisted Company Brain MCP connection operations inside its runtime."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse


HERMES_HOME = Path(os.environ.get("HERMES_HOME", "/opt/data")).resolve()
STATE_ROOT = HERMES_HOME / ".hub" / "company-integrations"
PROVIDERS = {
    "github": {
        "name": "github",
        "url": "https://api.githubcopilot.com/mcp/readonly",
    },
    "notion": {
        "name": "notion",
        "url": "https://mcp.notion.com/mcp",
    },
    "intercom": {
        "name": "intercom-readonly",
        "url": None,
    },
}


def emit(payload: dict) -> None:
    print(json.dumps(payload, separators=(",", ":"), sort_keys=True), flush=True)


def fail(code: str, message: str) -> None:
    emit({"error": code, "message": message})
    raise SystemExit(1)


def state_dir(provider: str) -> Path:
    path = STATE_ROOT / provider
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path, 0o700)
    return path


def atomic_json(path: Path, payload: dict) -> None:
    temporary = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}")
    descriptor = os.open(
        temporary,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL,
        0o600,
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, separators=(",", ":"), sort_keys=True)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def read_json(path: Path) -> dict:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        return payload if isinstance(payload, dict) else {}
    except (OSError, ValueError):
        return {}


def public_result(*, connected: bool, health: str, **extra: object) -> dict:
    result = {
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "connected": connected,
        "health": health,
    }
    result.update(extra)
    return result


def provider_config(provider: str, *, auth: str) -> dict:
    details = PROVIDERS[provider]
    config: dict = {
        "enabled": True,
        "url": details["url"],
        "connect_timeout": 45,
    }
    if auth == "oauth":
        config["auth"] = "oauth"
    if provider == "notion":
        # Notion's hosted MCP also exposes create/update/move tools. Company
        # Brain is read-only by policy, so only the documented search/fetch
        # tools are registered in Hermes (both raw naming variants included).
        config["tools"] = {
            "include": ["notion-search", "notion-fetch", "search", "fetch"],
        }
    return config


class FileOAuthFlow:
    """Duck-typed Hermes dashboard OAuth bridge backed by private files."""

    def __init__(self, provider: str, redirect_uri: str) -> None:
        self.provider = provider
        self.redirect_uri = redirect_uri
        self.root = state_dir(provider)
        self.expected_state: str | None = None

    async def publish_authorization_url(self, authorization_url: str) -> None:
        state = parse_qs(urlparse(authorization_url).query).get("state", [None])[0]
        if not state:
            raise ValueError("OAuth authorization URL did not include state")
        self.expected_state = state
        atomic_json(self.root / "flow.json", {
            "authorization_url": authorization_url,
            "created_at": time.time(),
            "state": state,
            "status": "authorization_required",
        })

    async def wait_for_callback(self, timeout: float = 300.0) -> tuple[str, str | None]:
        deadline = time.monotonic() + timeout
        callback_path = self.root / "callback.json"
        while time.monotonic() < deadline:
            callback = read_json(callback_path)
            if callback:
                callback_path.unlink(missing_ok=True)
                state = callback.get("state")
                if (
                    not isinstance(state, str)
                    or self.expected_state is None
                    or not secrets.compare_digest(self.expected_state, state)
                ):
                    raise RuntimeError("OAuth callback state mismatch")
                error = callback.get("error")
                if isinstance(error, str) and error:
                    raise RuntimeError("OAuth authorization was denied")
                code = callback.get("code")
                if not isinstance(code, str) or not code:
                    raise RuntimeError("OAuth callback did not include a code")
                return code, state
            await asyncio.sleep(0.25)
        raise TimeoutError("Timed out waiting for MCP OAuth callback")


def oauth_daemon(provider: str, redirect_uri: str) -> None:
    """Let Hermes perform discovery, DCR, PKCE, exchange and token storage."""
    root = state_dir(provider)
    cfg = provider_config(provider, auth="oauth")
    cfg["oauth"] = {
        "client_name": "Hawala Company Brain",
        "redirect_uri": redirect_uri,
    }
    persisted_cfg = json.loads(json.dumps(cfg))
    if provider == "github":
        client_id = os.environ.get("HERMES_GITHUB_MCP_CLIENT_ID", "").strip()
        client_secret = os.environ.get("HERMES_GITHUB_MCP_CLIENT_SECRET", "").strip()
        if not client_id or not client_secret:
            atomic_json(root / "result.json", public_result(
                connected=False,
                health="reauthorize_required",
                error="oauth_registration_required",
                message="GitHub OAuth App credentials are not installed in the Company runtime.",
            ))
            return
        cfg["oauth"].update({"client_id": client_id, "client_secret": client_secret})
        persisted_cfg["oauth"].update({
            "client_id": "${HERMES_GITHUB_MCP_CLIENT_ID}",
            "client_secret": "${HERMES_GITHUB_MCP_CLIENT_SECRET}",
        })
    flow = FileOAuthFlow(provider, redirect_uri)

    from hermes_cli.mcp_config import _probe_single_server, _save_mcp_server
    from tools.mcp_dashboard_oauth import dashboard_oauth_flow
    from tools.mcp_oauth import HermesTokenStorage, force_interactive_oauth
    from tools.mcp_oauth_manager import get_manager

    storage = HermesTokenStorage(PROVIDERS[provider]["name"])
    backup = storage.snapshot()
    previous_entry = get_manager().remove(
        PROVIDERS[provider]["name"],
        hermes_home=str(HERMES_HOME),
    )
    try:
        storage.remove()
        with force_interactive_oauth(), dashboard_oauth_flow(flow):
            tools = _probe_single_server(
                PROVIDERS[provider]["name"],
                cfg,
                connect_timeout=315,
            )
        if not storage.has_cached_tokens():
            raise RuntimeError("OAuth completed without a stored token")
        if not _save_mcp_server(PROVIDERS[provider]["name"], persisted_cfg):
            raise RuntimeError("Hermes rejected the MCP server configuration")
        atomic_json(root / "result.json", public_result(
            connected=True,
            health="healthy",
            tool_count=len(tools),
        ))
    except Exception as error:
        storage.restore(backup, only_if_absent=True)
        get_manager().restore_entry(
            PROVIDERS[provider]["name"],
            previous_entry,
            hermes_home=str(HERMES_HOME),
        )
        code = "oauth_registration_required" if provider == "github" else "oauth_failed"
        atomic_json(root / "result.json", public_result(
            connected=False,
            health="reauthorize_required",
            error=code,
            message=str(error)[:500],
        ))
    finally:
        (root / "pid").unlink(missing_ok=True)


def valid_redirect_uri(value: str) -> bool:
    try:
        parsed = urlparse(value)
    except ValueError:
        return False
    local = parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost"}
    return len(value) <= 2048 and (parsed.scheme == "https" or local) and bool(parsed.netloc) and not parsed.fragment


def authorize_start(provider: str, redirect_uri: str) -> None:
    if provider not in {"github", "notion"}:
        fail("oauth_not_supported", "This provider does not use MCP OAuth.")
    if not valid_redirect_uri(redirect_uri):
        fail("invalid_redirect_uri", "A valid HTTPS OAuth callback is required.")

    root = state_dir(provider)
    pid_payload = read_json(root / "pid")
    pid = pid_payload.get("pid")
    if isinstance(pid, int):
        try:
            os.kill(pid, 0)
            flow = read_json(root / "flow.json")
            if flow.get("authorization_url"):
                emit(flow)
                return
            fail("oauth_in_progress", "Authorization is already starting.")
        except ProcessLookupError:
            pass

    for name in ("callback.json", "flow.json", "result.json", "pid"):
        (root / name).unlink(missing_ok=True)
    process = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), "oauth_daemon", "--provider", provider, "--redirect-uri", redirect_uri],
        close_fds=True,
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    atomic_json(root / "pid", {"pid": process.pid})
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        result = read_json(root / "result.json")
        if result.get("error"):
            fail(str(result["error"]), str(result.get("message") or "OAuth could not start."))
        flow = read_json(root / "flow.json")
        if flow.get("authorization_url"):
            emit(flow)
            return
        if process.poll() is not None:
            break
        time.sleep(0.25)
    fail("oauth_start_failed", "Hermes could not start the OAuth flow.")


def authorize_complete(provider: str, callback_url: str) -> None:
    root = state_dir(provider)
    flow = read_json(root / "flow.json")
    expected_state = flow.get("state")
    if not isinstance(expected_state, str) or not expected_state:
        fail("oauth_session_missing", "Start a new authorization flow.")
    if not valid_redirect_uri(callback_url) or len(callback_url) > 10000:
        fail("invalid_callback", "The OAuth callback is invalid.")
    params = parse_qs(urlparse(callback_url).query)
    state = (params.get("state") or [""])[0]
    if not state or not secrets.compare_digest(expected_state, state):
        fail("oauth_state_mismatch", "The OAuth callback state did not match.")
    atomic_json(root / "callback.json", {
        "code": (params.get("code") or [""])[0],
        "error": (params.get("error") or [""])[0],
        "state": state,
    })
    deadline = time.monotonic() + 80
    while time.monotonic() < deadline:
        result = read_json(root / "result.json")
        if result:
            if result.get("connected") is True:
                emit(result)
                return
            fail(str(result.get("error") or "oauth_failed"), str(result.get("message") or "OAuth failed."))
        time.sleep(0.25)
    fail("oauth_completion_timeout", "Authorization was received but the MCP health check timed out.")


def connect_token(provider: str, token: str) -> None:
    if provider not in {"github", "notion"}:
        fail("token_not_supported", "This provider does not accept a bearer token here.")
    if not re.fullmatch(r"[^\s]{20,4096}", token):
        fail("invalid_token", "Enter a valid access token.")
    from hermes_cli.mcp_config import _probe_single_server, _save_bearer_auth_token, _save_mcp_server

    name = PROVIDERS[provider]["name"]
    cfg = provider_config(provider, auth="bearer")
    env_path = HERMES_HOME / ".env"
    env_backup = env_path.read_bytes() if env_path.is_file() else None
    try:
        cfg["headers"] = _save_bearer_auth_token(name, token)
        tools = _probe_single_server(name, cfg, connect_timeout=45)
        if not _save_mcp_server(name, cfg):
            raise RuntimeError("Hermes rejected the MCP server configuration")
        emit(public_result(connected=True, health="healthy", tool_count=len(tools)))
    except Exception:
        if env_backup is None:
            env_path.unlink(missing_ok=True)
        else:
            env_path.write_bytes(env_backup)
            os.chmod(env_path, 0o600)
        fail("token_connection_failed", "The provider rejected this token or could not be reached.")


def integration_status(provider: str) -> None:
    from hermes_cli.mcp_config import _get_mcp_servers, _oauth_tokens_present, _probe_single_server

    name = PROVIDERS[provider]["name"]
    servers = _get_mcp_servers()
    cfg = servers.get(name)
    if not isinstance(cfg, dict) or not cfg.get("enabled", True):
        emit(public_result(connected=False, health="disconnected"))
        return
    if cfg.get("auth") == "oauth" and not _oauth_tokens_present(name):
        emit(public_result(connected=False, health="reauthorize_required"))
        return
    try:
        tools = _probe_single_server(name, cfg, connect_timeout=30)
        emit(public_result(connected=True, health="healthy", tool_count=len(tools)))
    except Exception:
        emit(public_result(connected=False, health="reauthorize_required"))


def set_enabled(provider: str, enabled: bool) -> None:
    from hermes_cli.mcp_config import _get_mcp_servers, _save_mcp_server

    name = PROVIDERS[provider]["name"]
    cfg = _get_mcp_servers().get(name)
    if not isinstance(cfg, dict):
        fail("connection_not_configured", "Connect this provider before enabling it.")
    cfg = dict(cfg)
    cfg["enabled"] = enabled
    if not _save_mcp_server(name, cfg):
        fail("connection_update_failed", "Hermes rejected the integration update.")
    if not enabled:
        emit(public_result(connected=False, health="disabled", enabled=False))
        return
    # Reuse the same token-aware probe and annotate the result for the Worker.
    from hermes_cli.mcp_config import _oauth_tokens_present, _probe_single_server
    if cfg.get("auth") == "oauth" and not _oauth_tokens_present(name):
        emit(public_result(connected=False, health="reauthorize_required", enabled=True))
        return
    try:
        tools = _probe_single_server(name, cfg, connect_timeout=30)
        emit(public_result(connected=True, health="healthy", enabled=True, tool_count=len(tools)))
    except Exception:
        emit(public_result(connected=False, health="reauthorize_required", enabled=True))


def revoke(provider: str) -> None:
    if provider == "intercom":
        fail("managed_connection", "Intercom is managed by the runtime environment.")
    from hermes_cli.config import save_env_value
    from hermes_cli.mcp_config import _env_key_for_server, _get_mcp_servers, _save_mcp_server
    from tools.mcp_oauth import HermesTokenStorage
    from tools.mcp_oauth_manager import get_manager

    name = PROVIDERS[provider]["name"]
    HermesTokenStorage(name).remove()
    get_manager().remove(name, hermes_home=str(HERMES_HOME))
    save_env_value(_env_key_for_server(name), "")
    cfg = _get_mcp_servers().get(name)
    if isinstance(cfg, dict):
        cfg = dict(cfg)
        cfg["enabled"] = False
        _save_mcp_server(name, cfg)
    for path in state_dir(provider).iterdir():
        if path.is_file() and not path.is_symlink():
            path.unlink(missing_ok=True)
    emit(public_result(connected=False, health="disconnected"))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=("status", "authorize_start", "authorize_complete", "connect_token", "set_enabled", "revoke", "oauth_daemon"))
    parser.add_argument("--provider", required=True, choices=tuple(PROVIDERS))
    parser.add_argument("--redirect-uri", default="")
    parser.add_argument("--callback-url", default="")
    args = parser.parse_args()

    if args.operation == "status":
        integration_status(args.provider)
    elif args.operation == "authorize_start":
        authorize_start(args.provider, args.redirect_uri)
    elif args.operation == "authorize_complete":
        authorize_complete(args.provider, args.callback_url)
    elif args.operation == "connect_token":
        request = json.load(sys.stdin)
        connect_token(args.provider, str(request.get("token") or ""))
    elif args.operation == "set_enabled":
        request = json.load(sys.stdin)
        if not isinstance(request.get("enabled"), bool):
            fail("invalid_enabled_state", "Enabled state must be a boolean.")
        set_enabled(args.provider, request["enabled"])
    elif args.operation == "revoke":
        revoke(args.provider)
    else:
        oauth_daemon(args.provider, args.redirect_uri)


if __name__ == "__main__":
    main()
