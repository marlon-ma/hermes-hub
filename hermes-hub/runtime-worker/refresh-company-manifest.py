#!/usr/bin/env python3
"""Atomically refresh the read-only Company Base integrity manifest."""

from __future__ import annotations

import argparse
import hashlib
import os
import pathlib
import tempfile


def digest(path: pathlib.Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            value.update(chunk)
    return value.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=pathlib.Path)
    args = parser.parse_args()
    root = args.root.resolve()
    if root == pathlib.Path("/") or not root.is_dir():
        raise RuntimeError("Refusing unsafe Company Base root")
    manifest = root / "MANIFEST.sha256"
    files = sorted(
        path for path in root.rglob("*")
        if path.is_file() and path != manifest
    )
    descriptor, temporary = tempfile.mkstemp(dir=root, prefix=".MANIFEST.sha256-")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            for path in files:
                relative = path.relative_to(root)
                handle.write(f"{digest(path)}  ./{relative}\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, 0o644)
        os.replace(temporary, manifest)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise
    print(f"company_manifest_files={len(files)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
