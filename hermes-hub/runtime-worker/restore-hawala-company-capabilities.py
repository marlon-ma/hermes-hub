#!/usr/bin/env python3
"""Restore Hawala-specific skills and the read-only replica wrapper."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil


LEGACY_COMMAND = (
    'source ~/.zshrc >/dev/null 2>&1; '
    '/Users/mac/clawd/bin/hawala-sql-read'
)
RUNTIME_COMMAND = "/opt/data/bin/hawala-sql-read"


def hawala_skill_dirs(root: pathlib.Path) -> list[pathlib.Path]:
    result: list[pathlib.Path] = []
    for skill_file in root.glob("*/*/SKILL.md"):
        if skill_file.parent.name.startswith("hawala-"):
            result.append(skill_file.parent)
    return sorted(result)


def rewrite_runtime_paths(root: pathlib.Path) -> None:
    for path in root.rglob("*"):
        if not path.is_file() or path.is_symlink():
            continue
        try:
            content = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        updated = content.replace(LEGACY_COMMAND, RUNTIME_COMMAND)
        updated = updated.replace(
            "/Users/mac/clawd/bin/hawala-sql-read", RUNTIME_COMMAND
        )
        if updated != content:
            path.write_text(updated, encoding="utf-8")


def restore(
    source_skills: pathlib.Path,
    destinations: list[pathlib.Path],
    wrapper_source: pathlib.Path,
    runtime_home: pathlib.Path,
) -> dict[str, object]:
    skills = hawala_skill_dirs(source_skills)
    if not skills:
        raise RuntimeError(f"no Hawala skills found under {source_skills}")
    if not wrapper_source.is_file():
        raise FileNotFoundError(wrapper_source)

    installed: list[str] = []
    for destination in destinations:
        for source in skills:
            category = source.parent.name
            target = destination / category / source.name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(source, target, dirs_exist_ok=True)
            rewrite_runtime_paths(target)
            installed.append(str(target))

    bin_dir = runtime_home / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    wrapper_target = bin_dir / "hawala-sql-read"
    shutil.copy2(wrapper_source, wrapper_target)
    os.chmod(wrapper_target, 0o500)
    return {
        "hawala_skills": len(skills),
        "installed_copies": len(installed),
        "wrapper": str(wrapper_target),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source-skills", required=True, type=pathlib.Path)
    parser.add_argument("--destination-skills", required=True, action="append", type=pathlib.Path)
    parser.add_argument("--wrapper-source", required=True, type=pathlib.Path)
    parser.add_argument("--runtime-home", required=True, type=pathlib.Path)
    args = parser.parse_args()
    print(json.dumps(restore(
        args.source_skills,
        args.destination_skills,
        args.wrapper_source,
        args.runtime_home,
    ), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
