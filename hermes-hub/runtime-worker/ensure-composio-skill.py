#!/usr/bin/env python3
"""Install the connected-apps (Composio) skill into a Personal runtime volume.

The provisioner and the reconciler install this file themselves (see
provision-employee-runtimes.py / runtime_reconciler.CONTENT_FILES); this
script is the manual/ad-hoc path for an existing volume and the single place
the skill's on-disk contract (path, mode, ownership) is written down.

The content lives in skills/productivity/apps/SKILL.md next to this script so
the installer, the reconciler, and this helper all ship the same bytes.

Idempotent: re-running against a volume that already carries the current skill
reports "already present" and touches nothing.

    ensure-composio-skill.py /home/hermes/runtimes/data/<slug>-personal
"""
from __future__ import annotations

import argparse
import os
import pathlib
import sys

SKILL_RELATIVE = pathlib.Path("skills/productivity/apps/SKILL.md")
SKILL_SOURCE = pathlib.Path(__file__).resolve().with_name("skills") / "productivity" / "apps" / "SKILL.md"
MARKER = "<!-- hermes-composio-skill v3 -->"

# Volumes are owned by the container's mapped uid, not by `hermes`.
CONTAINER_UID = 109999
CONTAINER_GID = 109999


def skill_content() -> str:
    content = SKILL_SOURCE.read_text(encoding="utf-8")
    if MARKER not in content:
        raise RuntimeError(f"{SKILL_SOURCE} does not carry the expected marker {MARKER}")
    return content


def _restore_ownership(path: pathlib.Path) -> None:
    """Best effort: only root can chown, and inside a rootless user namespace
    the mapped uid is not chown-able at all (EINVAL). The mode is what keeps
    the agent from editing the rules it is bound by, so it is applied last and
    unconditionally rather than left to the chown's fate."""
    try:
        os.chown(path, CONTAINER_UID, CONTAINER_GID)
    except (PermissionError, OSError):
        pass
    finally:
        # Readable by the Agent UID, writable by nobody.
        os.chmod(path, 0o444)


def install_skill(data_dir: pathlib.Path) -> str:
    content = skill_content()
    skill = data_dir / SKILL_RELATIVE
    if skill.is_file():
        try:
            existing = skill.read_text(encoding="utf-8")
        except OSError:
            existing = ""
        if existing == content:
            if (skill.stat().st_mode & 0o777) != 0o444:
                _restore_ownership(skill)
                return "already present (mode corrected)"
            return "already present"
    skill.parent.mkdir(parents=True, exist_ok=True)
    if skill.exists():
        # A previous version may be 0444; make it replaceable.
        try:
            skill.chmod(0o644)
        except OSError:
            pass
        skill.unlink()
    skill.write_text(content, encoding="utf-8")
    _restore_ownership(skill)
    return "installed"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("data_dir", type=pathlib.Path,
                        help="Runtime data directory, e.g. /home/hermes/runtimes/data/<slug>-personal")
    args = parser.parse_args()
    if not args.data_dir.is_dir():
        print(f"Not a directory: {args.data_dir}", file=sys.stderr)
        return 1
    print(f"connected-app-tools SKILL.md: {install_skill(args.data_dir)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
