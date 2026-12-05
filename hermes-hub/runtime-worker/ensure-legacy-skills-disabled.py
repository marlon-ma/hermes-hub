#!/usr/bin/env python3
"""Disable the bundled skills whose scripts this deployment does not provide.

Two skills ship with the Hermes image and describe a setup that does not exist
here. An agent that follows either one reaches a dead end, which is exactly what
happened on 2026-08-06 when "summarize my unread email" came back as "the
configured email CLI (Himalaya) isn't installed".

  - `himalaya` — the binary is not in the runtime image at all.
  - `google-workspace` — its scripts expect the person to own a Google OAuth
    client. They never did here: the Hub used to overwrite the skill's
    google_api.py with its own gateway proxy. That proxy is gone; Gmail,
    Calendar and Drive are reached through Composio now (see the `composio`
    skill, which leads with mail), so the bundled skill describes a path with
    nothing behind it.

Renaming, not deleting: restoring either is a `mv` away if the ground changes.
Idempotent — a home with neither skill active is already converged.

    ensure-legacy-skills-disabled.py /home/hermes/runtimes/data/<slug>-personal
"""
from __future__ import annotations

import argparse
import os
import pathlib
import re
import stat
import sys
from typing import TextIO

# Every skill this deployment must keep out of the agent's discovery path,
# as (SKILL.md path, human label).
UNSUPPORTED_SKILLS: tuple[tuple[pathlib.Path, str], ...] = (
    (pathlib.Path("skills/productivity/google-workspace/SKILL.md"), "google-workspace"),
    (pathlib.Path("skills/email/himalaya/SKILL.md"), "himalaya"),
)
DISABLED_SUFFIX = ".disabled-unsupported-in-this-deployment"
PROFILE_SLUG = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

EXIT_ERROR = 2
EXIT_DRIFT = 3



def _read_regular_text(
    path: pathlib.Path,
    label: str,
    *,
    optional: bool = False,
) -> tuple[str, os.stat_result] | None:
    """Read one exact inode without following a runtime-controlled link."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = os.open(path, flags)
    except FileNotFoundError:
        if optional:
            return None
        raise ValueError(f"Missing {label}: {path}") from None
    except OSError as error:
        raise ValueError(f"Unsafe {label}: {path}: {error}") from error
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError(f"Unsafe {label}: not a regular file: {path}")
        with os.fdopen(descriptor, "r", encoding="utf-8") as handle:
            descriptor = -1
            return handle.read(), metadata
    finally:
        if descriptor >= 0:
            os.close(descriptor)


def _plain_directory(path: pathlib.Path, label: str, *, optional: bool = False) -> bool:
    """Validate one directory component without following it."""
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        if optional:
            return False
        raise ValueError(f"Missing {label}: {path}") from None
    if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISDIR(metadata.st_mode):
        raise ValueError(f"Unsafe {label} directory: {path}")
    return True


def _read_home_skill(
    home: pathlib.Path,
    relative: pathlib.Path,
    label: str,
    *,
    optional: bool = False,
) -> tuple[str, os.stat_result] | None:
    """Validate every path component from profile home before opening a skill."""
    _plain_directory(home, "profile home")
    parent = home
    for component in relative.parent.parts:
        parent /= component
        if not _plain_directory(parent, label, optional=optional):
            return None
    return _read_regular_text(home / relative, label, optional=optional)


def _installed_skill(home: pathlib.Path, relative: pathlib.Path, label: str) -> bool:
    """Return presence, rejecting a link/irregular entry as unsafe drift."""
    current = _read_home_skill(home, relative, label, optional=True)
    return current is not None


def disable_skill(home: pathlib.Path, relative: pathlib.Path, label: str) -> str:
    """Rename one skill out of the agent's discovery path."""
    skill = home / relative
    if _read_home_skill(home, relative, f"{label} skill", optional=True) is None:
        return "already disabled or absent"
    disabled = skill.with_name(skill.name + DISABLED_SUFFIX)
    if disabled.exists():
        # Any name other than SKILL.md keeps the package undiscoverable, so a
        # collision-safe suffix is enough and no audit evidence is deleted.
        index = 2
        while disabled.with_name(f"{disabled.name}.{index}").exists():
            index += 1
        disabled = disabled.with_name(f"{disabled.name}.{index}")
    skill.rename(disabled)
    return "disabled"


def profile_homes(data_dir: pathlib.Path) -> list[pathlib.Path]:
    """Every Hermes home under this runtime: the root, then child profiles.

    The runtime root is Hermes's default profile. Child profiles live below
    ``profiles/<slug>``; only the same conservative slug shape accepted by the
    profile tooling is considered.
    """
    _plain_directory(data_dir, "runtime root")
    homes = [data_dir]
    profiles = data_dir / "profiles"
    if not os.path.lexists(profiles):
        return homes
    if profiles.is_symlink() or not profiles.is_dir():
        raise ValueError(f"Unsafe profiles directory: {profiles}")
    with os.scandir(profiles) as entries:
        for entry in sorted(entries, key=lambda candidate: candidate.name):
            if entry.name == "default" or not PROFILE_SLUG.fullmatch(entry.name):
                continue
            if entry.is_symlink():
                raise ValueError(f"Unsafe child profile symlink: {entry.path}")
            if entry.is_dir(follow_symlinks=False):
                homes.append(pathlib.Path(entry.path))
    return homes


def skill_drift(home: pathlib.Path) -> list[str]:
    """Names of unsupported skills still discoverable in one home."""
    return [
        label for relative, label in UNSUPPORTED_SKILLS
        if _installed_skill(home, relative, f"{label} skill")
    ]


def converge_unsupported_skills(
    data_dir: pathlib.Path,
    *,
    write: bool,
    output: TextIO | None = None,
) -> int:
    """Check or repair every root/child profile in one runtime."""
    if output is None:
        output = sys.stdout
    homes = profile_homes(data_dir)

    if not write:
        drifted = False
        for home in homes:
            drift = skill_drift(home)
            drifted = drifted or bool(drift)
            state = f"still active: {', '.join(drift)}" if drift else "converged"
            print(f"{home}: {state}", file=output)
        return EXIT_DRIFT if drifted else 0

    for home in homes:
        results = [
            f"{label}={disable_skill(home, relative, label)}"
            for relative, label in UNSUPPORTED_SKILLS
        ]
        print(f"{home}: {'; '.join(results)}", file=output)

    remaining = {home: skill_drift(home) for home in homes}
    remaining = {home: drift for home, drift in remaining.items() if drift}
    if remaining:
        for home, drift in remaining.items():
            print(f"{home}: still active: {', '.join(drift)}", file=output)
        return EXIT_ERROR
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("data_dir", type=pathlib.Path,
                        help="Runtime data directory, e.g. /home/hermes/runtimes/data/<slug>-personal")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--check", action="store_true", help="Exit 3 when an unsupported skill is still active")
    action.add_argument("--write", action="store_true", help="Disable every unsupported skill")
    args = parser.parse_args()
    if not args.data_dir.is_dir():
        print(f"Not a directory: {args.data_dir}", file=sys.stderr)
        return 1
    # Keep the historical positional-only invocation as write mode: runtime
    # provisioning already calls this helper without an action flag.
    try:
        return converge_unsupported_skills(
            args.data_dir,
            write=args.write or not args.check,
        )
    except (OSError, UnicodeError, ValueError) as error:
        print(f"legacy-skills: {error}", file=sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
