#!/usr/bin/env python3
"""Retrofit the session/timeout/display baseline onto an existing runtime.

`provision-employee-runtimes.py` only writes config.yaml when the file does not
exist, so a runtime provisioned before the baseline (e.g. a Personal container)
never picks it up on its own. This script merges exactly the keys in
`runtime_config_baseline.OPTIMIZED_BASELINE` into an existing config.yaml and
touches nothing else — model routing, MCP servers, platforms, credentials all
pass through untouched.

Dry-run by default; pass --write to apply. Writing keeps a timestamped backup
next to the file and preserves its permissions. Run it twice and the second
pass reports "already aligned" and writes nothing.

Usage (from the host, against a runtime container):

    docker cp align-runtime-config.py <container>:/tmp/align-runtime-config.py
    docker cp runtime_config_baseline.py <container>:/tmp/runtime_config_baseline.py
    docker exec --user 10000:10000 <container> \\
        /opt/hermes/.venv/bin/python /tmp/align-runtime-config.py \\
        --config /opt/data/config.yaml --write

The gateway reads config.yaml at startup, so the change takes effect on the
next supervised restart — restart from outside the gateway, never from a turn
the gateway itself is serving.
"""

from __future__ import annotations

import argparse
import os
import pathlib
import sys
import tempfile
from datetime import UTC, datetime

import yaml

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from runtime_config_baseline import apply_baseline  # noqa: E402


def atomic_write(path: pathlib.Path, content: str, mode: int) -> None:
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        os.fchmod(descriptor, mode)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


# Registers the tool-gateway MCP surface on a runtime provisioned before it
# existed (provisioning only writes config.yaml once). Mirrors
# provision-employee-runtimes.composio_mcp_server_config(); kept literal here
# so this script stays copyable into a container on its own.
COMPOSIO_MCP_SERVER = {
    "url": "http://personal-tool-gateway:8788/mcp",
    "enabled": True,
    "connect_timeout": 30.0,
    "timeout": 90,
    "headers": {"Authorization": "Bearer ${HERMES_TOOL_GATEWAY_TOKEN}"},
}


def apply_composio_mcp(config: dict) -> tuple[dict, list[str]]:
    servers = config.get("mcp_servers")
    if not isinstance(servers, dict):
        servers = {}
    if servers.get("apps") == COMPOSIO_MCP_SERVER:
        return config, []
    merged = dict(config)
    merged["mcp_servers"] = {**servers, "apps": dict(COMPOSIO_MCP_SERVER)}
    return merged, ["mcp_servers.apps"]


def align(config_path: pathlib.Path, *, write: bool, composio_mcp: bool = False) -> int:
    if not config_path.is_file() or config_path.is_symlink():
        print(f"error: {config_path} is not a regular file", file=sys.stderr)
        return 2
    original = config_path.read_text(encoding="utf-8")
    current = yaml.safe_load(original) or {}
    if not isinstance(current, dict):
        print(f"error: {config_path} does not contain a YAML mapping", file=sys.stderr)
        return 2

    merged, changed = apply_baseline(current)
    if composio_mcp:
        merged, mcp_changed = apply_composio_mcp(merged)
        changed = [*changed, *mcp_changed]
    if not changed:
        print(f"{config_path}: already aligned, nothing to do")
        return 0

    for key in changed:
        print(f"  ~ {key}")
    if not write:
        print(f"{config_path}: {len(changed)} key(s) would change — re-run with --write to apply")
        return 0

    mode = config_path.stat().st_mode & 0o777
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    backup = config_path.with_name(f"{config_path.name}.pre-align-{stamp}")
    atomic_write(backup, original, mode)
    rendered = yaml.safe_dump(merged, sort_keys=False, allow_unicode=True)
    atomic_write(config_path, rendered, mode)
    print(f"{config_path}: {len(changed)} key(s) updated, backup at {backup}")
    print("Restart the gateway from outside (supervisor/systemd) for the change to take effect.")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config", default="/opt/data/config.yaml", help="Path to the runtime's config.yaml")
    parser.add_argument("--write", action="store_true", help="Apply the changes (default is a dry run)")
    parser.add_argument(
        "--composio-mcp",
        action="store_true",
        help="Also register the connected-apps MCP server (personal runtimes with the Composio path only)",
    )
    args = parser.parse_args()
    return align(pathlib.Path(args.config), write=args.write, composio_mcp=args.composio_mcp)


if __name__ == "__main__":
    raise SystemExit(main())
