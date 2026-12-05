#!/usr/bin/env python3
"""Create a content-safe manifest and consistent rollback snapshot for Hermes state."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
from datetime import UTC, datetime
from pathlib import Path


# The snapshot layout is discovered per runtime home instead of hard-coded to a
# fixed profile set (it used to only know profiles/hawala and profiles/dashboard,
# from the one-off pre-cutover run). Every home under runtimes/data/* is snapshotted
# by pointing --source at it; the profiles it actually contains are found at runtime.
#
# For each home we capture the run ledger and the runtime state, plus the same set
# for every profile that exists:
ROOT_DATABASES = (
    Path("state.db"),
    Path("kanban.db"),
)

# Files/directories captured both at the home root and, mirrored, under each profile.
PROFILE_DATABASES = (Path("state.db"),)
PROFILE_FILES = (
    Path("SOUL.md"),
    Path("config.yaml"),
)
PROFILE_DIRECTORIES = (
    Path("memories"),
    Path("sessions"),
)


def discover_targets(source: Path) -> tuple[list[Path], list[Path], list[Path]]:
    """Return (databases, files, directories) relative to ``source``.

    Missing entries are tolerated downstream (copy_* / sqlite_backup skip anything
    that is not present), so discovery only has to enumerate every profile that could
    hold state — it does not have to prove each artifact exists.
    """
    databases: list[Path] = list(ROOT_DATABASES)
    files: list[Path] = list(PROFILE_FILES)
    directories: list[Path] = list(PROFILE_DIRECTORIES)

    profiles_root = source / "profiles"
    if profiles_root.is_dir():
        for profile in sorted(item for item in profiles_root.iterdir() if item.is_dir()):
            prefix = Path("profiles") / profile.name
            databases.extend(prefix / relative for relative in PROFILE_DATABASES)
            files.extend(prefix / relative for relative in PROFILE_FILES)
            directories.extend(prefix / relative for relative in PROFILE_DIRECTORIES)
    return databases, files, directories


def digest(path: Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            value.update(chunk)
    return value.hexdigest()


def sqlite_backup(source: Path, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    source_connection = sqlite3.connect(f"file:{source}?mode=ro", uri=True)
    destination_connection = sqlite3.connect(destination)
    try:
        source_connection.backup(destination_connection, pages=4096)
    finally:
        destination_connection.close()
        source_connection.close()
    os.chmod(destination, 0o600)


def copy_file(root: Path, relative: Path, destination_root: Path) -> None:
    source = root / relative
    if not source.is_file():
        return
    destination = destination_root / "files" / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    os.chmod(destination, 0o600)


def copy_directory(root: Path, relative: Path, destination_root: Path) -> None:
    source = root / relative
    if not source.is_dir():
        return
    destination = destination_root / "files" / relative
    shutil.copytree(source, destination, copy_function=shutil.copy2)
    for path in destination.rglob("*"):
        if path.is_dir():
            os.chmod(path, 0o700)
        elif path.is_file():
            os.chmod(path, 0o600)


def build_manifest(destination: Path) -> dict[str, object]:
    entries = []
    for path in sorted(item for item in destination.rglob("*") if item.is_file()):
        if path.name == "manifest.json":
            continue
        entries.append(
            {
                "path": str(path.relative_to(destination)),
                "sha256": digest(path),
                "size": path.stat().st_size,
            }
        )
    return {
        "created_at": datetime.now(UTC).isoformat(),
        "files": entries,
        "format": "hermes-runtime-snapshot-v2",
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--destination", required=True, type=Path)
    args = parser.parse_args()

    source = args.source.resolve()
    destination = args.destination.resolve()
    if source == Path("/") or destination == Path("/") or source == destination:
        raise RuntimeError("Refusing unsafe snapshot path")
    if not source.is_dir():
        raise RuntimeError("Hermes source directory does not exist")
    if destination.exists():
        raise RuntimeError("Snapshot destination already exists")

    databases, files, directories = discover_targets(source)

    destination.mkdir(parents=True, mode=0o700)
    for relative in databases:
        database = source / relative
        if database.is_file():
            sqlite_backup(database, destination / "databases" / relative)
    for relative in files:
        copy_file(source, relative, destination)
    for relative in directories:
        copy_directory(source, relative, destination)

    manifest = build_manifest(destination)
    manifest_path = destination / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    os.chmod(manifest_path, 0o600)
    print(
        json.dumps(
            {
                "destination": str(destination),
                "file_count": len(manifest["files"]),
                "snapshot_bytes": sum(item["size"] for item in manifest["files"]),
            },
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
