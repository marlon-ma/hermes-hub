"""Re-snapshot the shared Company Base from the live company runtime.

`${HERMES_RUNTIME_ROOT}/company-base/hawala-current` is bind-mounted `:ro`
into every employee container as `/opt/company-base` ("Approved Hawala company
context"). Provisioning copies it once, so without this module it is a stale
provision-time snapshot that drifts further behind every brain release.

This refresher rebuilds two subtrees of that host directory from the company
container (the volume itself is 0700/uid-mapped, so file content only crosses
through ``docker exec`` — the same envelope the release applier uses):

  * ``knowledge/`` — the active brain release's ``/opt/data/knowledge`` tree,
    copied verbatim. Release activation is thereby the thing that updates what
    personal agents see.
  * ``skills/``    — only the directories named in the curation allowlist
    (``company-base-allowlist.txt``; see infra/runtime/). The isolation list in
    docs/COMPANY_BRAIN_CAPABILITY_MIGRATION.md (gaming, smart home, Apple
    personal automation, red-teaming, macOS control) must never appear there —
    a shared read-only surface is exactly where those must not travel.

Top-level files (AGENTS.md, SOUL.md, config.yaml) keep their provision-time
behavior; only the two subtrees are replaced. After a rebuild the existing
``refresh-company-manifest.py`` (atomic, refuses '/') re-stamps
``MANIFEST.sha256`` and the outcome lands in ``company_runtime_health`` via a
definer RPC so /company-settings can show snapshot age without SSH.

Because the mount is read-only from the host path, updated files appear inside
running containers without a restart; hermes-agent's in-process skills cache
may still hold the old parse until its documented reload (see
docs/company-brain-control-plane.md, "Company Base freshness").

Trigger points (wired in main(), see .sweep/wiring/brain.md):
  * after every company_config job whose request kind is ``brain_release``;
  * a daily safety net guarded by the manifest's mtime.

Environment:
  HERMES_RUNTIME_ROOT            host runtimes root (default /home/hermes/runtimes)
  HERMES_COMPANY_BASE_ALLOWLIST  allowlist path (default
                                 ${HERMES_RUNTIME_ROOT}/company-base/company-base-allowlist.txt)
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tarfile
import time
from datetime import datetime, timezone
from typing import Any

REFRESH_INTERVAL_SECONDS = 24 * 3600.0
# One skill directory per line, relative to /opt/data/skills. Nested one level
# (e.g. "hawala/company-brain-search") is the shipped layout.
_SKILL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,80}(/[A-Za-z0-9][A-Za-z0-9._-]{0,80})?$")


class CompanyBaseError(RuntimeError):
    pass


def _iso(timestamp: float | None = None) -> str:
    moment = datetime.fromtimestamp(timestamp, tz=timezone.utc) if timestamp else datetime.now(timezone.utc)
    return moment.isoformat(timespec="seconds").replace("+00:00", "Z")


class CompanyBaseRefresher:
    """Rebuilds the Company Base snapshot and records its freshness."""

    def __init__(self, clock: Any = time.monotonic) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self.runtime_root = pathlib.Path(
            os.environ.get("HERMES_RUNTIME_ROOT", "/home/hermes/runtimes")
        )
        default_allowlist = self.runtime_root / "company-base" / "company-base-allowlist.txt"
        self.allowlist_path = pathlib.Path(
            os.environ.get("HERMES_COMPANY_BASE_ALLOWLIST", str(default_allowlist))
        )
        self._clock = clock
        self._next_run = 0.0

    # ------------------------------------------------------------------ timing

    def due(self) -> bool:
        """Daily safety net, guarded by the manifest's mtime so a worker
        restart right after a refresh does not trigger another one."""
        if self._clock() < self._next_run:
            return False
        manifest = self.base_root() / "MANIFEST.sha256"
        try:
            age = time.time() - manifest.stat().st_mtime
        except OSError:
            return True
        if age < REFRESH_INTERVAL_SECONDS:
            self._next_run = self._clock() + (REFRESH_INTERVAL_SECONDS - age)
            return False
        return True

    def base_root(self) -> pathlib.Path:
        return self.runtime_root / "company-base" / "hawala-current"

    # ----------------------------------------------------------------- helpers

    @staticmethod
    def company_target(runtime: Any) -> Any | None:
        for target in runtime.targets.values():
            if target.container_ref and getattr(target, "workspace_mode", "") == "company":
                return target
        return None

    def _exec_tar(self, target: Any, directory: str, names: list[str]) -> bytes | None:
        """`tar -cf -` a set of paths out of the container; None when absent."""
        completed = subprocess.run(
            [
                self.docker_bin, "exec", "--user", "0:0",
                target.container_ref, "tar", "-cf", "-", "-C", directory, *names,
            ],
            check=False, capture_output=True, timeout=180,
        )
        if completed.returncode != 0:
            return None
        return completed.stdout

    @staticmethod
    def _safe_extract(archive: bytes, destination: pathlib.Path) -> int:
        """Extract regular files/dirs only, refusing traversal, links, devices."""
        extracted = 0
        with tarfile.open(fileobj=io.BytesIO(archive)) as handle:
            for member in handle.getmembers():
                name = pathlib.PurePosixPath(member.name)
                if name.is_absolute() or ".." in name.parts:
                    raise CompanyBaseError(f"unsafe tar member: {member.name!r:.120}")
                if member.isdir():
                    (destination / name).mkdir(parents=True, exist_ok=True)
                    continue
                if not member.isreg():
                    # Symlinks/hardlinks/devices never belong in a shared
                    # read-only context tree; skip rather than fail the run.
                    print(f"company_base_skip_member name={member.name[:120]}", flush=True)
                    continue
                path = destination / name
                path.parent.mkdir(parents=True, exist_ok=True)
                source = handle.extractfile(member)
                if source is None:
                    continue
                with source, open(path, "wb") as sink:
                    shutil.copyfileobj(source, sink)
                os.chmod(path, 0o644)
                extracted += 1
        return extracted

    def _allowlist(self) -> list[str] | None:
        """Skill dirs to snapshot; None when the allowlist file is absent."""
        try:
            raw = self.allowlist_path.read_text(encoding="utf-8")
        except OSError:
            return None
        names: list[str] = []
        for line in raw.splitlines():
            entry = line.split("#", 1)[0].strip()
            if not entry:
                continue
            if not _SKILL_RE.match(entry):
                print(f"company_base_allowlist_invalid entry={entry[:80]}", flush=True)
                continue
            names.append(entry)
        return names

    @staticmethod
    def _swap_subtree(root: pathlib.Path, staging: pathlib.Path, name: str) -> None:
        """Replace root/<name> with staging/<name> in one rename per side."""
        fresh = staging / name
        if not fresh.exists():
            return
        current = root / name
        retired = root / f".old-{name}"
        if retired.exists():
            shutil.rmtree(retired)
        if current.exists():
            os.replace(current, retired)
        os.replace(fresh, current)
        if retired.exists():
            shutil.rmtree(retired)

    # ----------------------------------------------------------------- refresh

    def _snapshot(self, target: Any) -> dict[str, Any]:
        root = self.base_root()
        root.mkdir(parents=True, exist_ok=True)
        staging = root.parent / ".staging-refresh"
        if staging.exists():
            shutil.rmtree(staging)
        staging.mkdir(parents=True)
        try:
            # Active release knowledge tree, verbatim. Absent on a first run
            # with no activated release — snapshot skills only, exactly like
            # provisioning day one.
            knowledge = self._exec_tar(target, "/opt/data", ["knowledge"])
            if knowledge is not None:
                self._safe_extract(knowledge, staging)
            else:
                print("company_base_knowledge_absent detail=no_active_release", flush=True)

            allowlist = self._allowlist()
            if allowlist is None:
                # Curation input missing: leave the existing skills subtree
                # untouched rather than shipping everything or deleting all.
                print(
                    f"company_base_allowlist_missing path={self.allowlist_path}",
                    flush=True,
                )
            else:
                (staging / "skills").mkdir(exist_ok=True)
                for name in allowlist:
                    archive = self._exec_tar(target, "/opt/data/skills", [name])
                    if archive is None:
                        # Same posture as the provisioning needles: a missing
                        # skill dir is logged and skipped, never fatal.
                        print(f"company_base_skill_missing skill={name}", flush=True)
                        continue
                    self._safe_extract(archive, staging / "skills")

            self._swap_subtree(root, staging, "knowledge")
            if allowlist is not None:
                self._swap_subtree(root, staging, "skills")
        finally:
            shutil.rmtree(staging, ignore_errors=True)

        file_count = self._refresh_manifest(root)
        manifest_sha = hashlib.sha256((root / "MANIFEST.sha256").read_bytes()).hexdigest()
        return {
            "refreshed_at": _iso(),
            "file_count": file_count,
            "manifest_sha": manifest_sha,
        }

    def _refresh_manifest(self, root: pathlib.Path) -> int:
        script = pathlib.Path(__file__).with_name("refresh-company-manifest.py")
        completed = subprocess.run(
            [sys.executable, str(script), str(root)],
            check=False, capture_output=True, text=True, timeout=120,
        )
        if completed.returncode != 0:
            raise CompanyBaseError(
                f"manifest refresh failed: {completed.stderr.strip()[:160]}"
            )
        match = re.search(r"company_manifest_files=(\d+)", completed.stdout)
        return int(match.group(1)) if match else 0

    def _record(self, bridge: Any, target: Any, result: dict[str, Any]) -> None:
        try:
            bridge.rest(
                "rpc/record_company_base_refresh",
                method="POST",
                payload={
                    "target_runtime_id": target.runtime_id,
                    "target_file_count": result["file_count"],
                    "target_manifest_sha": result["manifest_sha"],
                    "target_detail": {"refreshed_at": result["refreshed_at"]},
                },
            )
        except Exception as error:  # noqa: BLE001 - freshness reporting must not fail a refresh
            print(
                f"company_base_record_failed type={type(error).__name__}",
                flush=True,
            )

    # ------------------------------------------------------------- entrypoints

    def refresh_all(self, bridge: Any, runtime: Any) -> dict[str, Any] | None:
        """Snapshot now; never raises into the worker loop."""
        self._next_run = self._clock() + REFRESH_INTERVAL_SECONDS
        target = self.company_target(runtime)
        if target is None:
            print("company_base_refresh_skipped detail=no_company_target", flush=True)
            return None
        try:
            result = self._snapshot(target)
        except BaseException as error:
            detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:240]
            print(
                f"company_base_refresh_failed type={type(error).__name__} detail={detail}",
                flush=True,
            )
            return None
        self._record(bridge, target, result)
        print(
            f"company_base_refreshed files={result['file_count']} "
            f"sha={result['manifest_sha'][:12]}",
            flush=True,
        )
        return result

    def refresh_after_job(self, bridge: Any, runtime: Any, job: dict[str, Any]) -> None:
        """Post-release hook: refresh when the finished job was a brain
        release. Runs even after a failed apply — the snapshot mirrors whatever
        is actually inside the container, which is exactly what /opt/company-base
        readers are being promised."""
        request = job.get("request") if isinstance(job.get("request"), dict) else {}
        if request.get("kind") != "brain_release":
            return
        self.refresh_all(bridge, runtime)


if __name__ == "__main__":
    print(json.dumps({"error": "refresh_company_base is a worker module, not a CLI"}))
    raise SystemExit(2)
