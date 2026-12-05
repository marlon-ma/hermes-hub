#!/usr/bin/env python3
"""Keep a runtime's per-platform skill visibility in sync with the repo manifest.

The 2026-08-07 Slack trim (171 skills exposed → 86) was applied by editing the
company runtime's live config.yaml — `skills.platform_disabled.slack`, the
mechanism `hermes_cli/skills_config.py` reads (platform list unions with the
global `skills.disabled` list). Like every hand-edit, it had no carrier in git:
the next provisioned runtime would be born with all 171 again and nothing would
notice the drift. This script gives the trim a home:

    skills-visibility.yaml   the manifest, committed and reviewed in this repo
    --export                 print the runtime's current skills section as
                             manifest YAML (adopt a hand-tuned state into git)
    --check                  exit 3 when the runtime drifted from the manifest
    --write                  enforce the manifest onto the runtime's config.yaml

Only the `skills` section is ever touched; model routing, platforms, MCP
servers pass through untouched. Writing keeps a timestamped backup and
preserves file permissions, and a second run is a no-op.

Adoption flow for the company runtime:

    docker cp sync-skills-visibility.py <container>:/tmp/
    docker exec --user 10000:10000 <container> /opt/hermes/.venv/bin/python \\
        /tmp/sync-skills-visibility.py --config /opt/data/config.yaml --export
    # paste the output into runtime-worker/skills-visibility.yaml, commit,
    # then --check from cron/doctor keeps future drift visible.

An empty manifest enforces nothing (and --check passes): the repo ships the
mechanism; the first --export commit ships the policy.
"""

from __future__ import annotations

import argparse
import os
import pathlib
import re
import sys
import tempfile
from datetime import UTC, datetime

import yaml


MANIFEST_PATH = pathlib.Path(__file__).with_name("skills-visibility.yaml")
SKILL_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$")
PLATFORM_NAME = re.compile(r"^[a-z][a-z0-9_]{0,39}$")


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


def normalize_names(values: object, label: str) -> list[str]:
    """Validated, sorted, de-duplicated skill names. Mirrors upstream's
    tolerance for null/scalar forms but refuses names it cannot have meant."""
    if values is None:
        return []
    if isinstance(values, str):
        values = [values]
    if not isinstance(values, list):
        raise ValueError(f"{label} must be a list of skill names")
    names = set()
    for value in values:
        name = str(value).strip()
        if not name:
            continue
        if not SKILL_NAME.fullmatch(name):
            raise ValueError(f"{label} contains an invalid skill name: {name!r}")
        names.add(name)
    return sorted(names)


def skills_section(config: dict) -> dict:
    """The normalized `skills` visibility state of a config/manifest mapping."""
    raw = config.get("skills") or {}
    if not isinstance(raw, dict):
        raise ValueError("skills section must be a mapping")
    platform_disabled = raw.get("platform_disabled") or {}
    if not isinstance(platform_disabled, dict):
        raise ValueError("skills.platform_disabled must be a mapping")
    normalized_platforms = {}
    for platform, values in platform_disabled.items():
        if not isinstance(platform, str) or not PLATFORM_NAME.fullmatch(platform):
            raise ValueError(f"invalid platform name: {platform!r}")
        normalized_platforms[platform] = normalize_names(values, f"skills.platform_disabled.{platform}")
    return {
        "disabled": normalize_names(raw.get("disabled"), "skills.disabled"),
        "platform_disabled": dict(sorted(normalized_platforms.items())),
    }


def load_yaml_mapping(path: pathlib.Path, label: str) -> dict:
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"{label} is not a regular file: {path}")
    loaded = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    if not isinstance(loaded, dict):
        raise ValueError(f"{label} does not contain a YAML mapping: {path}")
    return loaded


def render_manifest(section: dict) -> str:
    return yaml.safe_dump(
        {"schema_version": 1, "skills": section},
        sort_keys=False,
        allow_unicode=True,
    )


def manifest_is_empty(section: dict) -> bool:
    return not section["disabled"] and not any(section["platform_disabled"].values())


def diff_lines(manifest: dict, runtime: dict) -> list[str]:
    """Human-readable drift between manifest policy and runtime state."""
    lines = []
    scopes = [("disabled", None)] + [
        ("platform_disabled", platform)
        for platform in sorted(set(manifest["platform_disabled"]) | set(runtime["platform_disabled"]))
    ]
    for key, platform in scopes:
        wanted = set(manifest[key] if platform is None else manifest[key].get(platform, []))
        actual = set(runtime[key] if platform is None else runtime[key].get(platform, []))
        scope = "global" if platform is None else platform
        for name in sorted(wanted - actual):
            lines.append(f"  {scope}: {name} should be disabled but is exposed")
        for name in sorted(actual - wanted):
            lines.append(f"  {scope}: {name} is disabled but the manifest does not say so")
    return lines


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config", default="/opt/data/config.yaml", help="Path to the runtime's config.yaml")
    parser.add_argument("--manifest", default=str(MANIFEST_PATH), help="Path to skills-visibility.yaml")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--export", action="store_true", help="Print the runtime's skills section as manifest YAML")
    mode.add_argument("--check", action="store_true", help="Exit 3 when the runtime drifted from the manifest")
    mode.add_argument("--write", action="store_true", help="Enforce the manifest onto the runtime's config.yaml")
    args = parser.parse_args()

    config_path = pathlib.Path(args.config)
    try:
        config = load_yaml_mapping(config_path, "config")
        runtime = skills_section(config)
        if args.export:
            sys.stdout.write(render_manifest(runtime))
            return 0
        manifest = skills_section(load_yaml_mapping(pathlib.Path(args.manifest), "manifest"))
    except ValueError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2

    if manifest_is_empty(manifest):
        print("manifest enforces nothing yet — run --export on the runtime and commit the result")
        return 0

    drift = diff_lines(manifest, runtime)
    if args.check:
        if not drift:
            print(f"{config_path}: matches the manifest")
            return 0
        print(f"{config_path}: drifted from the manifest in {len(drift)} place(s):")
        for line in drift:
            print(line)
        return 3

    if not drift:
        print(f"{config_path}: already matches the manifest, nothing to do")
        return 0
    for line in drift:
        print(line)
    original = config_path.read_text(encoding="utf-8")
    merged = dict(config)
    merged["skills"] = {
        **(config.get("skills") if isinstance(config.get("skills"), dict) else {}),
        "disabled": manifest["disabled"],
        "platform_disabled": manifest["platform_disabled"],
    }
    file_mode = config_path.stat().st_mode & 0o777
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    backup = config_path.with_name(f"{config_path.name}.pre-skills-sync-{stamp}")
    atomic_write(backup, original, file_mode)
    atomic_write(config_path, yaml.safe_dump(merged, sort_keys=False, allow_unicode=True), file_mode)
    print(f"{config_path}: skills visibility enforced, backup at {backup}")
    print("Restart the gateway from outside (supervisor/systemd) for the change to take effect.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
