#!/usr/bin/env python3
"""Create the runtime bridge target file from rootless container secret files."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import tempfile


def api_key_from_env(path: pathlib.Path) -> str:
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("export "):
            line = line[7:].lstrip()
        if line.startswith("API_SERVER_KEY="):
            return line.split("=", 1)[1].strip().strip("\"'")
    raise RuntimeError(f"API_SERVER_KEY is missing from {path}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    parser.add_argument(
        "--target",
        action="append",
        required=True,
        metavar="RUNTIME_ID,LOOPBACK_URL,SECRET_ENV,CONTAINER_REF,WORKSPACE_MODE",
    )
    args = parser.parse_args()

    targets: dict[str, dict[str, str]] = {}
    for raw_target in args.target:
        parts = raw_target.split(",", 4)
        if len(parts) not in (3, 4, 5):
            raise RuntimeError("Runtime target requires 3, 4, or 5 comma-separated fields")
        runtime_id, base_url, secret_path = parts[:3]
        container_ref = parts[3] if len(parts) >= 4 else ""
        workspace_mode = parts[4] if len(parts) == 5 else "personal"
        if not re.fullmatch(r"[0-9a-f-]{36}", runtime_id, re.IGNORECASE):
            raise RuntimeError(f"Invalid runtime ID: {runtime_id}")
        if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{2,5}", base_url):
            raise RuntimeError(f"Invalid loopback URL: {base_url}")
        if container_ref and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", container_ref):
            raise RuntimeError(f"Invalid container reference: {container_ref}")
        if workspace_mode not in ("company", "personal"):
            raise RuntimeError(f"Invalid workspace mode: {workspace_mode}")
        targets[runtime_id] = {
            "api_key": api_key_from_env(pathlib.Path(secret_path)),
            "base_url": base_url,
            "profile": "default",
            "workspace_mode": workspace_mode,
        }
        if container_ref:
            targets[runtime_id]["container_ref"] = container_ref

    output = pathlib.Path(args.output)
    output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    file_descriptor, temporary_path = tempfile.mkstemp(dir=output.parent, prefix=".runtime-targets-")
    try:
        os.fchmod(file_descriptor, 0o600)
        with os.fdopen(file_descriptor, "w", encoding="utf-8") as handle:
            json.dump(targets, handle, separators=(",", ":"), sort_keys=True)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, output)
    except BaseException:
        try:
            os.unlink(temporary_path)
        except FileNotFoundError:
            pass
        raise
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
