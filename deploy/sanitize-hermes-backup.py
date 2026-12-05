#!/usr/bin/env python3
"""Create a Linux-portable Hermes backup that excludes the daylight profile."""

from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path, PurePosixPath
import sys
import zipfile

import yaml


RUNTIME_STATE_NAMES = {
    ".restart_last_processed.json",
    "gateway_state.json",
    "processes.json",
    "restart_loop.json",
}


def excluded(name: str) -> bool:
    normalized = name.rstrip("/")
    if not normalized:
        return False

    parts = PurePosixPath(normalized).parts
    if parts[:2] == ("profiles", "daylight"):
        return True
    if parts[0] == "bin":
        return True
    if len(parts) >= 3 and parts[0] == "profiles" and parts[2] == "bin":
        return True

    basename = parts[-1]
    if basename.endswith(".lock") or basename.endswith(".pid"):
        return True
    if basename.startswith(".npm_lock_hash_"):
        return True
    if basename in RUNTIME_STATE_NAMES:
        return True
    if basename == ".DS_Store":
        return True
    return False


def sanitize_config(raw: bytes) -> bytes:
    config = yaml.safe_load(raw.decode("utf-8"))
    if not isinstance(config, dict):
        raise ValueError("config.yaml is not a mapping")

    def sanitize_routing(section: dict) -> None:
        section["multiplex_profiles"] = False
        routes = section.get("profile_routes")
        if not isinstance(routes, list):
            return
        routes = [
            route
            for route in routes
            if not (
                isinstance(route, dict)
                and str(route.get("profile", "")).strip().lower() == "daylight"
            )
        ]
        if routes:
            section["profile_routes"] = routes
        else:
            section.pop("profile_routes", None)

    # Current Hermes stores routing under gateway. Keep compatibility with
    # older backups that used top-level keys without adding legacy keys to a
    # current config.
    gateway = config.get("gateway")
    if isinstance(gateway, dict):
        sanitize_routing(gateway)
    if "multiplex_profiles" in config or "profile_routes" in config:
        sanitize_routing(config)

    rendered = yaml.safe_dump(
        config,
        allow_unicode=True,
        default_flow_style=False,
        sort_keys=False,
    )
    return rendered.encode("utf-8")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()

    source = args.source.expanduser().resolve()
    output = args.output.expanduser().resolve()
    if source == output:
        parser.error("source and output must be different files")
    if not source.is_file():
        parser.error(f"source does not exist: {source}")

    output.parent.mkdir(parents=True, exist_ok=True)
    temp_output = output.with_name(f".{output.name}.tmp")
    if temp_output.exists():
        temp_output.unlink()

    copied = 0
    removed = 0
    config_seen = False
    try:
        with zipfile.ZipFile(source, "r") as src, zipfile.ZipFile(
            temp_output,
            "w",
            compression=zipfile.ZIP_DEFLATED,
            compresslevel=6,
            allowZip64=True,
        ) as dst:
            for info in src.infolist():
                if excluded(info.filename):
                    removed += 1
                    continue
                payload = src.read(info)
                if info.filename == "config.yaml":
                    payload = sanitize_config(payload)
                    config_seen = True
                dst.writestr(info, payload)
                copied += 1

        if not config_seen:
            raise RuntimeError("source archive did not contain config.yaml")
        with zipfile.ZipFile(temp_output, "r") as check:
            bad = check.testzip()
            if bad is not None:
                raise RuntimeError(f"archive verification failed at {bad}")
            if any(excluded(info.filename) for info in check.infolist()):
                raise RuntimeError("excluded entries remain in output archive")
            checked_config = yaml.safe_load(check.read("config.yaml"))
            if not isinstance(checked_config, dict):
                raise RuntimeError("sanitized config.yaml is not a mapping")
            sections = [checked_config]
            if isinstance(checked_config.get("gateway"), dict):
                sections.append(checked_config["gateway"])
            for section in sections:
                if section.get("multiplex_profiles") is True:
                    raise RuntimeError("multiplex_profiles remains enabled")
                routes = section.get("profile_routes") or []
                if any(
                    isinstance(route, dict)
                    and str(route.get("profile", "")).strip().lower() == "daylight"
                    for route in routes
                ):
                    raise RuntimeError("daylight profile route remains in config")

        os.chmod(temp_output, 0o600)
        os.replace(temp_output, output)
        print(f"copied_entries={copied}")
        print(f"removed_entries={removed}")
        print(f"output_bytes={output.stat().st_size}")
        print(f"sha256={sha256(output)}")
        return 0
    except BaseException:
        if temp_output.exists():
            temp_output.unlink()
        raise


if __name__ == "__main__":
    sys.exit(main())
