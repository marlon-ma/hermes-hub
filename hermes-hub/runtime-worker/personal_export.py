"""Takeout: the worker half of "Export my workspace".

The Hub's request_personal_export RPC has already created (or reset) the
per-user row by the time it reaches this queue. This module does the parts only
the host can do:

  1. Verify the owner's personal container exists AND is running — a stopped
     container means "Your Saad isn't running right now", not a broken export.
  2. Measure the workspace (du inside the container). Above the 500MB guard the
     export fails honestly with `too_large` instead of producing a file the
     download route would refuse.
  3. Stream a READ-ONLY tar out of the container (`docker exec … tar -cz` to
     stdout — nothing is ever staged inside the container) through `openssl
     enc` into an encrypted archive under HERMES_EXPORT_DIR, where the Hub's
     signed download route serves it.
  4. Record the one-time passphrase on the row. The Hub reveals it exactly once
     and nulls the column; the `authenticated` column grants never include it.

Archives expire 24 hours after they are ready: expire_due() marks rows and
deletes files on a 15-minute cadence, so a forgotten download does not sit on
the host forever.

Only the owner's workspace content is exported: sessions, MEMORY.md, USER.md,
SOUL.md, and workspace files. Credentials, helper scripts, and tool state under
/opt/data/.hub or dotfiles are deliberately NOT in the candidate list — a
takeout must never hand back live OAuth tokens.
"""

from __future__ import annotations

import os
import pathlib
import re
import secrets
import subprocess
import tempfile
import time
from datetime import UTC, datetime, timedelta
from typing import Any

EXPORT_TTL_HOURS = 24
DEFAULT_MAX_BYTES = 500 * 1024 * 1024
EXPIRE_SWEEP_INTERVAL_SECONDS = 15 * 60
# A worker that dies mid-export leaves the row `running` with a 15-minute
# lease that nothing ever reads back — request_personal_export()'s Hub RPC
# only resets rows that are ready/failed/expired, so a stranded `running` row
# makes "Prepare export" a permanent no-op. Sweep expired leases back to a
# terminal, honest state (same pattern as PersonalOps/TriggerFireRelay in
# personal_ops.py) so the next click can retry.
LEASE_SWEEP_INTERVAL_SECONDS = 60

# Top-level entries under /opt/data worth handing back to the owner. Everything
# else (`.hub` helpers, `.config`, credential stores, cron plumbing) stays.
EXPORT_CANDIDATES = ("MEMORY.md", "USER.md", "SOUL.md", "sessions", "workspace", "projects", "notes")

_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_CONTAINER_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")

PASSPHRASE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"  # no 0/O/1/l/i ambiguity


def iso_now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def generate_passphrase(groups: int = 6, group_length: int = 5) -> str:
    """Copy-once passphrase: 6 groups of 5 unambiguous characters (~148 bits)."""
    return "-".join(
        "".join(secrets.choice(PASSPHRASE_ALPHABET) for _ in range(group_length))
        for _ in range(groups)
    )


class ExportStepError(RuntimeError):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code


class PersonalExporter:
    def __init__(self) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self.export_dir = pathlib.Path(
            os.environ.get("HERMES_EXPORT_DIR", "/home/hermes/hub-exports")
        )
        self.max_bytes = int(os.environ.get("HERMES_EXPORT_MAX_BYTES", str(DEFAULT_MAX_BYTES)))
        self._last_expire_sweep = 0.0
        self._next_lease_sweep = 0.0

    # ------------------------------------------------------------------ queue

    def _sweep_stale_leases(self, bridge: Any) -> None:
        """Fail `running` rows whose lease expired (a worker died mid-export).

        Self-throttled to LEASE_SWEEP_INTERVAL_SECONDS so it can sit directly
        on the claim() hot path without an extra PATCH every 5s.
        """
        now = time.monotonic()
        if now < self._next_lease_sweep:
            return
        self._next_lease_sweep = now + LEASE_SWEEP_INTERVAL_SECONDS
        try:
            bridge.rest(
                "personal_exports",
                method="PATCH",
                query=[
                    ("status", "eq.running"),
                    ("lease_expires_at", f"lt.{iso_now()}"),
                ],
                payload={
                    "status": "failed",
                    "error_code": "worker_timeout",
                    "completed_at": iso_now(),
                    "updated_at": iso_now(),
                },
                prefer="return=minimal",
            )
        except Exception as error:  # noqa: BLE001 - the sweep must never stall the loop
            if getattr(error, "status", None) != 404:
                print(f"personal_export_lease_sweep_failed status={getattr(error, 'status', None)}", flush=True)

    def claim(self, bridge: Any) -> dict[str, Any] | None:
        # Both the SELECT and the claiming PATCH must be inside this guard:
        # main() calls claim() unguarded every iteration, and a non-404
        # HttpFailure (or a raw URLError/socket.timeout from the transport)
        # escaping either call would crash the loop — systemd's
        # Restart=on-failure then tight-loops the whole worker, taking chat
        # down with it. See S6 in the 20260807 integration review; codebase
        # rule: any new worker claim path MUST swallow non-404 HttpFailure
        # (and transport errors) and return None.
        self._sweep_stale_leases(bridge)
        try:
            rows = bridge.rest(
                "personal_exports",
                query=[
                    ("select", "id,organization_id,user_id,runtime_id,status"),
                    ("status", "eq.pending"),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
            if not rows:
                return None
            row = rows[0]
            timestamp = iso_now()
            claimed = bridge.rest(
                "personal_exports",
                method="PATCH",
                query=[
                    ("id", f"eq.{row['id']}"),
                    ("status", "eq.pending"),
                    ("claimed_by", "is.null"),
                    # PostgREST's default `return=representation` is RETURNING *,
                    # which needs SELECT on every column — but `authenticated`'s
                    # grant (20260807145000_personal_takeout_export.sql:63-67)
                    # deliberately excludes `passphrase`. An explicit `select=`
                    # here restricts the PATCH's response representation to
                    # exactly the granted column list, so PostgREST never
                    # touches the ungranted column. See L1 in ROUND3_FINDINGS.
                    (
                        "select",
                        "id,organization_id,user_id,runtime_id,status,error_code,"
                        "passphrase_revealed_at,size_bytes,expires_at,claimed_by,"
                        "claimed_at,lease_expires_at,completed_at,created_at,updated_at",
                    ),
                ],
                payload={
                    "claimed_at": timestamp,
                    "claimed_by": bridge.user_id,
                    "lease_expires_at": (datetime.now(UTC) + timedelta(minutes=15))
                    .isoformat()
                    .replace("+00:00", "Z"),
                    "status": "running",
                    "updated_at": timestamp,
                },
                prefer="return=representation",
            )
        except Exception as error:  # noqa: BLE001 - any claim failure must not stall the loop
            status = getattr(error, "status", None)
            if status == 404:
                return None
            print(f"personal_export_claim_failed status={status}", flush=True)
            return None
        return claimed[0] if claimed else None

    # ------------------------------------------------------------- container io

    def _container_ref(self, bridge: Any, runtime: Any, row: dict[str, Any]) -> str | None:
        runtime_id = row.get("runtime_id")
        if not isinstance(runtime_id, str) or not _UUID_RE.match(runtime_id):
            return None
        target = runtime.targets.get(runtime_id)
        if target is not None and target.container_ref:
            return target.container_ref
        try:
            rows = bridge.rest(
                "runtime_instances",
                query=[("select", "container_ref"), ("id", f"eq.{runtime_id}")],
            )
        except Exception:  # noqa: BLE001
            return None
        ref = rows[0].get("container_ref") if rows else None
        if isinstance(ref, str) and _CONTAINER_RE.match(ref):
            return ref
        return None

    def _run(self, argv: list[str], timeout: int = 60, stdin: str | None = None):
        """Every subprocess goes through here so tests can fake the host."""
        return subprocess.run(
            argv, check=False, capture_output=True, text=True, input=stdin, timeout=timeout,
        )

    def _docker(self, args: list[str], timeout: int = 60):
        return self._run([self.docker_bin, *args], timeout=timeout)

    def _container_running(self, container: str) -> bool:
        completed = self._docker(["inspect", "--format", "{{.State.Running}}", container])
        return completed.returncode == 0 and completed.stdout.strip() == "true"

    def _existing_paths(self, container: str) -> list[str]:
        probe = "; ".join(
            f'[ -e "/opt/data/{path}" ] && echo "{path}"' for path in EXPORT_CANDIDATES
        ) + "; true"
        completed = self._docker(["exec", container, "sh", "-c", probe])
        if completed.returncode != 0:
            raise ExportStepError("container_unavailable", f"probe failed: {completed.stderr[:160]}")
        listed = [line.strip() for line in completed.stdout.splitlines() if line.strip()]
        return [path for path in EXPORT_CANDIDATES if path in listed]

    def _workspace_bytes(self, container: str, paths: list[str]) -> int:
        quoted = " ".join(f'"/opt/data/{path}"' for path in paths)
        completed = self._docker(["exec", container, "sh", "-c", f"du -cb {quoted} | tail -1"])
        if completed.returncode != 0:
            raise ExportStepError("size_check_failed", f"du failed: {completed.stderr[:160]}")
        try:
            return int(completed.stdout.split()[0])
        except (IndexError, ValueError) as error:
            raise ExportStepError("size_check_failed", f"du output unreadable: {error}") from error

    # ------------------------------------------------------------------ archive

    def archive_path(self, export_id: str) -> pathlib.Path:
        return self.export_dir / f"{export_id}.tar.gz.enc"

    def _build_archive(self, export_id: str, container: str, paths: list[str], passphrase: str) -> int:
        self.export_dir.mkdir(mode=0o750, parents=True, exist_ok=True)
        archive = self.archive_path(export_id)
        descriptor, key_file = tempfile.mkstemp(prefix="hermes-export-key-")
        try:
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(passphrase)
            names = " ".join(f'"{path}"' for path in paths)
            # READ-ONLY export: tar runs inside the container and streams to
            # stdout; nothing is written into the container. The passphrase
            # travels via the 0600 key file, never argv.
            pipeline = (
                "set -o pipefail; "
                f"{self.docker_bin} exec {container} tar -cz -C /opt/data {names} "
                f"| openssl enc -aes-256-cbc -pbkdf2 -pass file:{key_file} -out {archive}"
            )
            completed = self._run(["bash", "-c", pipeline], timeout=900)
            if completed.returncode != 0 or not archive.exists() or archive.stat().st_size == 0:
                archive.unlink(missing_ok=True)
                raise ExportStepError("archive_failed", f"pipeline failed: {completed.stderr[:160]}")
            size = archive.stat().st_size
            if size > self.max_bytes:
                archive.unlink(missing_ok=True)
                raise ExportStepError("too_large", f"archive {size} bytes exceeds cap")
            os.chmod(archive, 0o644)  # content is encrypted; the Hub user must read it
            return size
        finally:
            pathlib.Path(key_file).unlink(missing_ok=True)

    # ----------------------------------------------------------------- process

    def _patch(self, bridge: Any, export_id: str, payload: dict[str, Any]) -> None:
        bridge.rest(
            "personal_exports",
            method="PATCH",
            query=[("id", f"eq.{export_id}")],
            payload={**payload, "updated_at": iso_now()},
            prefer="return=minimal",
        )

    def process(self, bridge: Any, runtime: Any, row: dict[str, Any]) -> None:
        export_id = str(row["id"])
        if not _UUID_RE.match(export_id):
            return
        try:
            container = self._container_ref(bridge, runtime, row)
            if container is None or not self._container_running(container):
                raise ExportStepError("container_unavailable", "container missing or stopped")
            paths = self._existing_paths(container)
            if not paths:
                raise ExportStepError("nothing_to_export", "no exportable entries under /opt/data")
            total = self._workspace_bytes(container, paths)
            if total > self.max_bytes:
                raise ExportStepError("too_large", f"workspace {total} bytes exceeds cap")
            passphrase = generate_passphrase()
            size = self._build_archive(export_id, container, paths, passphrase)
            self._patch(bridge, export_id, {
                "status": "ready",
                "error_code": None,
                "passphrase": passphrase,
                "size_bytes": size,
                "expires_at": (datetime.now(UTC) + timedelta(hours=EXPORT_TTL_HOURS))
                .isoformat().replace("+00:00", "Z"),
                "completed_at": iso_now(),
            })
            print(f"personal_export={export_id} status=ready size={size}", flush=True)
        except BaseException as error:
            code = error.code if isinstance(error, ExportStepError) else "export_failed"
            try:
                self._patch(bridge, export_id, {
                    "status": "failed", "error_code": code, "completed_at": iso_now(),
                })
            except BaseException:
                pass
            detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:240]
            print(
                f"personal_export={export_id} status=failed code={code} "
                f"type={type(error).__name__} detail={detail}",
                flush=True,
            )

    # ------------------------------------------------------------------ expiry

    def expire_due(self, bridge: Any, now: float | None = None) -> None:
        """Mark past-deadline archives expired and delete their files.

        Cheap (one indexed read most passes) and self-throttled to a 15-minute
        cadence so it can sit directly on the poll loop.
        """
        current = time.monotonic() if now is None else now
        if current - self._last_expire_sweep < EXPIRE_SWEEP_INTERVAL_SECONDS:
            return
        self._last_expire_sweep = current
        try:
            rows = bridge.rest(
                "personal_exports",
                query=[
                    ("select", "id"),
                    ("status", "eq.ready"),
                    ("expires_at", f"lt.{iso_now()}"),
                    ("limit", "20"),
                ],
            )
        except Exception as error:  # noqa: BLE001 - the sweep must never stall the loop
            if getattr(error, "status", None) != 404:
                print(f"personal_export_expiry_read_failed status={getattr(error, 'status', None)}", flush=True)
            return
        for row in rows or []:
            export_id = str(row.get("id", ""))
            if not _UUID_RE.match(export_id):
                continue
            try:
                self.archive_path(export_id).unlink(missing_ok=True)
                self._patch(bridge, export_id, {"status": "expired", "passphrase": None})
                print(f"personal_export={export_id} status=expired", flush=True)
            except Exception as error:  # noqa: BLE001
                print(f"personal_export={export_id} expiry_failed type={type(error).__name__}", flush=True)
