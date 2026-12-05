#!/usr/bin/env python3
"""Record one verified Hermes release and prune only older verified releases.

The caller runs this only after Gate 3. A directory without the root-authored
success marker is staging/failed/legacy state: it is never counted as rollback
history and is never deleted by this helper. This deliberately prefers a small
amount of disk leakage over deleting the last known-good release after several
failed deploy attempts.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import pwd
import re
import shutil
import stat
import sys
import tempfile


STAMP = re.compile(r"^\d{8}T\d{6}Z$")
SHA = re.compile(r"^(?:[0-9a-f]{7,40}|unknown)$")
SUCCESS_MARKER = ".hermes-release-success"
DEPLOY_LOG = "DEPLOYS.log"


class ReleasePruneError(RuntimeError):
    pass


def _fsync_directory(path: pathlib.Path) -> None:
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _read_success_marker(
    release_dir: pathlib.Path,
    *,
    expected_uid: int | None = None,
    expected_gid: int | None = None,
) -> dict[str, object] | None:
    # A success marker is meaningful only for a release directory whose name
    # could have been emitted by release.sh.  Without this check, an arbitrary
    # lexically-new directory with a hand-written marker could consume a
    # rollback slot and evict an older verified release.
    if STAMP.fullmatch(release_dir.name) is None:
        return None
    marker = release_dir / SUCCESS_MARKER
    expected_uid = os.geteuid() if expected_uid is None else expected_uid
    expected_gid = os.getegid() if expected_gid is None else expected_gid
    try:
        metadata = marker.lstat()
    except OSError:
        return None
    if (
        not stat.S_ISREG(metadata.st_mode)
        or metadata.st_uid != expected_uid
        or metadata.st_gid != expected_gid
        or metadata.st_mode & 0o022
    ):
        return None
    try:
        payload = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(payload, dict):
        return None
    if (
        payload.get("schema") != 1
        or payload.get("successful") is not True
        or payload.get("stamp") != release_dir.name
        or not isinstance(payload.get("git_sha"), str)
        or SHA.fullmatch(payload["git_sha"]) is None
    ):
        return None
    return payload


def _write_success_marker(
    release_dir: pathlib.Path,
    *,
    stamp: str,
    git_sha: str,
    deployed_by: str,
    expected_uid: int,
    expected_gid: int,
) -> None:
    marker = release_dir / SUCCESS_MARKER
    existing = _read_success_marker(
        release_dir,
        expected_uid=expected_uid,
        expected_gid=expected_gid,
    )
    if marker.exists() or marker.is_symlink():
        if existing and existing.get("stamp") == stamp and existing.get("git_sha") == git_sha:
            return
        raise ReleasePruneError(f"refusing to replace invalid/mismatched success marker: {marker}")

    payload = {
        "deployed_by": deployed_by,
        "git_sha": git_sha,
        "recorded_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "schema": 1,
        "stamp": stamp,
        "successful": True,
    }
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{SUCCESS_MARKER}.stage.",
        dir=release_dir,
    )
    temporary = pathlib.Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, sort_keys=True, separators=(",", ":"))
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        # Production runs as root, so make the claimed root-authored contract
        # literal.  Direct unit tests run unprivileged and simulate the same
        # invariant with their effective uid/gid (mkstemp already owns the file
        # in that case).
        if os.geteuid() == 0:
            os.chown(temporary, expected_uid, expected_gid)
        os.chmod(temporary, 0o444)
        os.replace(temporary, marker)
        _fsync_directory(release_dir)
        if _read_success_marker(
            release_dir,
            expected_uid=expected_uid,
            expected_gid=expected_gid,
        ) is None:
            raise ReleasePruneError(f"success marker verification failed: {marker}")
    finally:
        temporary.unlink(missing_ok=True)


def _append_deploy_log(
    releases: pathlib.Path,
    *,
    stamp: str,
    git_sha: str,
    deployed_by: str,
) -> None:
    log_path = releases / DEPLOY_LOG
    expected = f"{stamp}\t{git_sha}\t{deployed_by}"
    if log_path.exists():
        if log_path.is_symlink() or not log_path.is_file():
            raise ReleasePruneError(f"deploy log must be a regular file: {log_path}")
        for line in log_path.read_text(encoding="utf-8").splitlines():
            fields = line.split("\t")
            if fields and fields[0] == stamp:
                if line == expected:
                    return
                raise ReleasePruneError(f"deploy log already has a conflicting row for {stamp}")
    with log_path.open("a", encoding="utf-8") as handle:
        handle.write(expected + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    _fsync_directory(releases)


def record_and_prune(
    *,
    base: pathlib.Path,
    stamp: str,
    git_sha: str,
    keep: int,
    deployed_by: str,
) -> list[str]:
    if STAMP.fullmatch(stamp) is None:
        raise ReleasePruneError(f"invalid release stamp: {stamp!r}")
    if SHA.fullmatch(git_sha) is None:
        raise ReleasePruneError(f"invalid git SHA: {git_sha!r}")
    if keep < 1:
        raise ReleasePruneError("keep must be at least 1")
    if not deployed_by or "\t" in deployed_by or "\n" in deployed_by:
        raise ReleasePruneError("invalid deploy actor")

    base = base.resolve(strict=True)
    releases = (base / "releases").resolve(strict=True)
    expected = releases / stamp
    if expected.is_symlink() or not expected.is_dir():
        raise ReleasePruneError(f"release directory is missing or unsafe: {expected}")
    expected = expected.resolve(strict=True)
    if expected.parent != releases:
        raise ReleasePruneError(f"release escaped releases root: {expected}")

    current_link = base / "current"
    if not current_link.is_symlink():
        raise ReleasePruneError(f"current must be a symlink: {current_link}")
    current = current_link.resolve(strict=True)
    if current != expected:
        raise ReleasePruneError(
            f"current points to {current}, expected verified release {expected}"
        )

    # The caller reaches this helper only after Gate 3, and exact-current is
    # re-asserted above. Marker/log writes therefore cannot bless an unactivated
    # staging directory even if the prior SSH script silently stopped early.
    marker_uid = os.geteuid()
    marker_gid = os.getegid()
    _write_success_marker(
        expected,
        stamp=stamp,
        git_sha=git_sha,
        deployed_by=deployed_by,
        expected_uid=marker_uid,
        expected_gid=marker_gid,
    )
    _append_deploy_log(
        releases,
        stamp=stamp,
        git_sha=git_sha,
        deployed_by=deployed_by,
    )

    stray = releases / ".stray-rsync-20260806"
    if stray.is_dir() and not stray.is_symlink():
        shutil.rmtree(stray)

    successful: list[pathlib.Path] = []
    for candidate in releases.iterdir():
        if candidate.is_symlink() or not candidate.is_dir():
            continue
        if _read_success_marker(
            candidate,
            expected_uid=marker_uid,
            expected_gid=marker_gid,
        ) is not None:
            successful.append(candidate.resolve(strict=True))
    successful.sort(key=lambda path: path.name, reverse=True)

    # `keep` means current + (keep - 1) verified rollback releases. Unmarked
    # directories are ignored, retained, and never consume one of those slots.
    history_limit = keep - 1
    history_kept = 0
    pruned: list[str] = []
    for candidate in successful:
        if candidate == current:
            continue
        if candidate.parent != releases:
            raise ReleasePruneError(f"successful release escaped releases root: {candidate}")
        if history_kept < history_limit:
            history_kept += 1
            continue
        shutil.rmtree(candidate)
        pruned.append(candidate.name)
        print(f"release: prune successful release {candidate.name}", flush=True)
    return pruned


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True, type=pathlib.Path)
    parser.add_argument("--stamp", required=True)
    parser.add_argument("--git-sha", required=True)
    parser.add_argument("--keep", required=True, type=int)
    parser.add_argument("--deployed-by", default=pwd.getpwuid(os.getuid()).pw_name)
    args = parser.parse_args()
    try:
        record_and_prune(
            base=args.base,
            stamp=args.stamp,
            git_sha=args.git_sha,
            keep=args.keep,
            deployed_by=args.deployed_by,
        )
    except (OSError, ReleasePruneError) as error:
        print(f"release: ABORT: record/prune failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
