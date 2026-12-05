#!/usr/bin/env python3
"""Install agent-building into an already-provisioned Personal runtime config.

New runtimes get this from provision-employee-runtimes.py. Pilots that were
provisioned before agent building existed need the same two things without
being reprovisioned:

  * the `hawala-hub` MCP server entry, pointing at the registry sidecar
  * nothing else — the sidecar container and the skill file are installed by
    the caller (docker compose up, docker cp), because this script only ever
    touches config.yaml

Idempotent: running it twice is a no-op. Mirrors ensure-company-capabilities.py.

    python3 ensure-personal-agent-builder.py /path/to/personal/config.yaml
"""

from __future__ import annotations

import argparse
import os
import pathlib
import tempfile

import yaml

AGENT_REGISTRY_MCP_URL = "http://agent-registry:8791/mcp"


def ensure_agent_registry_mcp(config: dict) -> dict:
    servers = config.setdefault("mcp_servers", {})
    if not isinstance(servers, dict):
        raise RuntimeError("The mcp_servers configuration must be a mapping")
    entry = servers.setdefault("hawala-hub", {})
    if not isinstance(entry, dict):
        raise RuntimeError("The hawala-hub MCP configuration must be a mapping")
    entry.update({
        "url": AGENT_REGISTRY_MCP_URL,
        "enabled": True,
        "connect_timeout": 30.0,
    })
    return config


def ensure_bounded_delegation(config: dict) -> dict:
    """An agent-authoring runtime must not also auto-approve its children."""
    delegation = config.setdefault("delegation", {})
    if not isinstance(delegation, dict):
        raise RuntimeError("Delegation configuration must be a mapping")
    delegation["subagent_auto_approve"] = False
    return config


def atomic_write(path: pathlib.Path, content: str) -> None:
    mode = path.stat().st_mode & 0o777
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=pathlib.Path)
    args = parser.parse_args()
    config = yaml.safe_load(args.config.read_text(encoding="utf-8")) or {}
    if not isinstance(config, dict):
        raise RuntimeError("Existing runtime configuration is invalid")
    ensure_agent_registry_mcp(config)
    ensure_bounded_delegation(config)
    atomic_write(args.config, yaml.safe_dump(config, sort_keys=False))


if __name__ == "__main__":
    main()
