#!/usr/bin/env python3
"""Install or refresh the Jev decision plugin on an already-provisioned runtime.

New runtimes get agent-plugins/hawala-jev from provision-employee-runtimes.py.
Volumes provisioned before it existed need two things without being
reprovisioned:

  * the flattened plugin tree at ``<data>/plugins/hawala-jev`` and its skill
    at ``<data>/skills/hawala/jev/SKILL.md``, root-owned and read-only;
  * ``hawala-jev`` in ``plugins.enabled`` of the runtime's config.yaml.

Runs *inside* the container (reconcile-personal-runtimes.py stages the source
tree and this script next to each other) with the image's venv python, so
PyYAML is available. Idempotent: a converged runtime reports no change. It
never touches ``plugins.entries`` — the gate mode is an operator decision made
per runtime — and never restarts anything; the config change takes effect on
the next supervised gateway start.

    ensure-hawala-jev.py --config /opt/data/config.yaml --data-dir /opt/data \\
        --source /tmp/hawala-jev.XXXX [--write | --dry-run]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import shutil
import sys
import tempfile

import yaml

PLUGIN_NAME = "hawala-jev"
PACKAGE = "jev_decisions"
SKILL_RELATIVE = pathlib.PurePosixPath("hawala/jev/SKILL.md")


def _digest(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def planned_files(source: pathlib.Path, data_dir: pathlib.Path) -> dict[pathlib.Path, pathlib.Path]:
    """target -> source for every file the runtime layout needs."""
    entrypoint = source / "hermes_plugin" / "__init__.py"
    manifest = source / "plugin.yaml"
    package_dir = source / PACKAGE
    skill = source / "skill" / "SKILL.md"
    if not entrypoint.is_file() or not manifest.is_file() or not package_dir.is_dir() or not skill.is_file():
        raise RuntimeError(f"hawala-jev plugin layout is incomplete: {source}")
    target = data_dir / "plugins" / PLUGIN_NAME
    plan = {
        target / "__init__.py": entrypoint,
        target / "plugin.yaml": manifest,
        data_dir / "skills" / SKILL_RELATIVE: skill,
    }
    for module in sorted(package_dir.glob("*.py")):
        plan[target / PACKAGE / module.name] = module
    return plan


def _install_file(source: pathlib.Path, target: pathlib.Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    parent_mode = target.parent.stat().st_mode & 0o777
    temporary = None
    try:
        # A standalone installer may own its read-only plugin tree without
        # running as root. Restore its exact mode even if the copy fails.
        if target.parent.stat().st_uid == os.geteuid():
            target.parent.chmod(parent_mode | 0o200)
        descriptor, temporary = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
        with os.fdopen(descriptor, "wb") as handle, source.open("rb") as source_handle:
            shutil.copyfileobj(source_handle, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o444)
        if os.geteuid() == 0:
            os.chown(temporary, 0, 0)
        os.replace(temporary, target)
    finally:
        if temporary is not None and os.path.exists(temporary):
            os.unlink(temporary)
        if target.parent.stat().st_uid == os.geteuid():
            target.parent.chmod(parent_mode)


def sync_files(source: pathlib.Path, data_dir: pathlib.Path, *, write: bool) -> list[str]:
    """Copy drifted files into place; return the runtime-relative paths that changed."""
    changed: list[str] = []
    for target, origin in planned_files(source, data_dir).items():
        if target.is_file() and _digest(target) == _digest(origin) and (target.stat().st_mode & 0o777) == 0o444:
            continue
        changed.append(str(target.relative_to(data_dir)))
        if write:
            _install_file(origin, target)
    if write:
        for directory in (data_dir / "plugins" / PLUGIN_NAME, data_dir / "plugins" / PLUGIN_NAME / PACKAGE):
            os.chmod(directory, 0o555)
            if os.geteuid() == 0:
                os.chown(directory, 0, 0)
    return changed


def ensure_enabled(config_path: pathlib.Path, *, write: bool) -> bool:
    """Add hawala-jev to plugins.enabled. Returns True when the file changes."""
    config = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}
    if not isinstance(config, dict):
        raise RuntimeError("config.yaml is not a mapping")
    plugins = config.setdefault("plugins", {})
    if not isinstance(plugins, dict):
        raise RuntimeError("plugins section is not a mapping")
    enabled = plugins.setdefault("enabled", [])
    if not isinstance(enabled, list):
        raise RuntimeError("plugins.enabled is not a list")
    if PLUGIN_NAME in enabled:
        return False
    if not write:
        return True
    enabled.append(PLUGIN_NAME)
    original_stat = config_path.stat()
    mode = original_stat.st_mode & 0o777
    descriptor, temporary = tempfile.mkstemp(prefix=f".{config_path.name}.", dir=config_path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(yaml.safe_dump(config, sort_keys=False, allow_unicode=True))
            handle.flush()
            os.fsync(handle.fileno())
        if os.geteuid() == 0:
            os.chown(temporary, original_stat.st_uid, original_stat.st_gid)
        os.chmod(temporary, mode)
        os.replace(temporary, config_path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=pathlib.Path, required=True)
    parser.add_argument("--data-dir", type=pathlib.Path, required=True)
    parser.add_argument("--source", type=pathlib.Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--write", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    write = bool(args.write)
    try:
        files = sync_files(args.source, args.data_dir, write=write)
        config_changed = ensure_enabled(args.config, write=write)
    except (OSError, RuntimeError, yaml.YAMLError) as error:
        print(json.dumps({"error": f"{type(error).__name__}: {error}"}), file=sys.stderr)
        return 1
    report = {
        "mode": "write" if write else "dry-run",
        "files_changed": files,
        "config_changed": config_changed,
        "restart_required": bool(config_changed or files) and write,
    }
    if not files and not config_changed:
        report["summary"] = "already converged, nothing to do"
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
