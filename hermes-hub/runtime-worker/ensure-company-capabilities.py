#!/usr/bin/env python3
"""Install non-secret Company Brain capability bindings into a runtime config."""

from __future__ import annotations

import os
import pathlib
import tempfile

import yaml


def ensure_readonly_mcp(
    config: dict,
    *,
    name: str,
    server_path: str,
    environment_names: tuple[str, ...],
) -> dict:
    servers = config.setdefault("mcp_servers", {})
    server = servers.get(name)
    if server is None:
        server = {
            "command": "/opt/hermes/.venv/bin/python3",
            "args": [server_path],
            "enabled": True,
        }
        servers[name] = server
    if not isinstance(server, dict):
        raise RuntimeError(f"The {name} MCP configuration must be a mapping")
    server["command"] = "/opt/hermes/.venv/bin/python3"
    server["args"] = [server_path]
    server["enabled"] = True
    environment = server.setdefault("env", {})
    if not isinstance(environment, dict):
        raise RuntimeError(f"The {name} MCP env configuration must be a mapping")
    for environment_name in environment_names:
        environment[environment_name] = f"${{{environment_name}}}"
    return config


def ensure_intercom_env_reference(config: dict) -> dict:
    return ensure_readonly_mcp(
        config,
        name="intercom-readonly",
        server_path="/opt/data/tools/intercom-readonly/server.py",
        environment_names=("INTERCOM_ACCESS_TOKEN",),
    )


def ensure_github_env_reference(config: dict) -> dict:
    return ensure_readonly_mcp(
        config,
        name="github-readonly",
        server_path="/opt/data/tools/github-readonly/server.py",
        environment_names=("GITHUB_TOKEN",),
    )


def ensure_sentry_env_reference(config: dict) -> dict:
    return ensure_readonly_mcp(
        config,
        name="sentry-readonly",
        server_path="/opt/data/tools/sentry-readonly/server.py",
        environment_names=("SENTRY_AUTH_TOKEN", "SENTRY_ORG", "SENTRY_PROJECT"),
    )


def ensure_exa_mcp(config: dict) -> dict:
    """Restore the legacy read-only Exa MCP without embedding credentials."""
    servers = config.setdefault("mcp_servers", {})
    exa = servers.setdefault("exa", {})
    if not isinstance(exa, dict):
        raise RuntimeError("Exa MCP configuration must be a mapping")
    exa.update({
        "url": "https://mcp.exa.ai/mcp",
        "connect_timeout": 60.0,
        "enabled": True,
    })
    return config


def enable_company_slack_entrance(config: dict) -> dict:
    platforms = config.setdefault("platforms", {})
    slack = platforms.setdefault("slack", {})
    if not isinstance(slack, dict):
        raise RuntimeError("Slack platform configuration must be a mapping")
    slack["enabled"] = True
    return config


def bind_company_terminal_cwd(config: dict) -> dict:
    """Keep tool execution inside the Company runtime volume."""
    terminal = config.setdefault("terminal", {})
    if not isinstance(terminal, dict):
        raise RuntimeError("Terminal configuration must be a mapping")
    terminal["cwd"] = "/opt/data/workspace"
    return config


def atomic_write(path: pathlib.Path, content: str) -> None:
    mode = path.stat().st_mode & 0o777
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main() -> None:
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=pathlib.Path)
    args = parser.parse_args()
    config = yaml.safe_load(args.config.read_text(encoding="utf-8")) or {}
    ensure_intercom_env_reference(config)
    ensure_github_env_reference(config)
    ensure_sentry_env_reference(config)
    ensure_exa_mcp(config)
    enable_company_slack_entrance(config)
    bind_company_terminal_cwd(config)
    atomic_write(args.config, yaml.safe_dump(config, sort_keys=False))


if __name__ == "__main__":
    main()
