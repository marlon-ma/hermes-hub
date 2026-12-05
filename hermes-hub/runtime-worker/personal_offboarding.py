"""Retire a personal workspace: the worker half of Offboarding v1.

The admin RPC (request_personal_offboarding) has already disabled sign-in and
marked the membership 'offboarding' by the time a row reaches this queue. This
module does the parts only the host can do, in order:

  1. archive          — stream the volume out with `docker cp - | gzip |
                        openssl enc` into an encrypted archive with a 30-day
                        retention stamp. Key and archive live in separate
                        root-of-trust directories on the host.
  2. remove_container — `docker rm -f` so restart policies cannot resurrect it.
  3. remove_composio  — retire the runtime's Composio broker credential:
                        delete secrets/{slug}-composio.env and drop the
                        runtime's entry from composio/runtime-registry.json
                        (flock + atomic rewrite, mirroring the provisioner's
                        update_composio_registry). Recorded only when Composio
                        material exists, so non-Composio retirements are
                        byte-identical to before this step existed.
  4. remove_target    — drop the runtime from runtime-targets.json (also kills
                        the standing 403-poll class for dead runtimes).
  5. finalize         — complete_personal_offboarding RPC: membership
                        'revoked', runtime 'retired', Slack identity deleted.

Composio ordering note: Hub-side Composio offboarding
(hermes-hub/lib/composio/offboarding.ts — freeze accounts, disable/delete
triggers, revoke/delete connected accounts, drop the session row) must run
FIRST, before this module's container/credential teardown. The flow that
drives retirement is the admin route app/api/company-settings/offboard/
route.ts calling the request_personal_offboarding RPC, which enqueues the
row this Python-only worker claims — so the Hub route is where
offboardPersonalComposio() must be invoked (follow-up wiring; this module
deliberately does not reach into Supabase's Composio tables itself). Until
that wiring lands, remove_composio still guarantees the runtime's broker
token is dead: the registry entry removal makes the composio-broker reject
the sidecar's bearer token even if remote revocation lagged.

Steps are recorded per-row so a retry resumes after the last completed step —
important because 2 and 3 are destructive and must not repeat once done. A
missing container downgrades container-bound steps to 'skipped_*' rather than
failing: offboarding someone whose runtime was never provisioned (or already
removed by a previous attempt) must succeed.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import os
import pathlib
import re
import secrets
import subprocess
import tempfile
import time
from datetime import UTC, datetime, timedelta
from typing import Any

STEPS = (
    "archive",
    "remove_container",
    "remove_composio",
    "remove_target",
    "finalize",
)
ARCHIVE_RETENTION_DAYS = 30
ARCHIVE_SWEEP_INTERVAL_SECONDS = 6 * 60 * 60

_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_CONTAINER_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")


class OffboardingStepError(RuntimeError):
    def __init__(self, step: str, detail: str) -> None:
        super().__init__(detail)
        self.step = step


def iso_now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


class PersonalOffboarder:
    def __init__(self) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self.archive_dir = pathlib.Path(
            os.environ.get("HERMES_OFFBOARD_ARCHIVE_DIR", "/home/hermes/offboard-archives")
        )
        self.key_dir = pathlib.Path(
            os.environ.get(
                "HERMES_OFFBOARD_KEY_DIR", "/home/hermes/.config/hermes-hub/offboard-keys"
            )
        )
        self.targets_file = os.environ.get("HERMES_RUNTIME_TARGETS_FILE", "")
        self.secrets_dir = pathlib.Path(
            os.environ.get("HERMES_RUNTIME_SECRETS_DIR", "/home/hermes/runtimes/secrets")
        )
        # The provisioner writes the broker registry at
        # {runtime_root}/composio/runtime-registry.json; secrets_dir is
        # {runtime_root}/secrets, so the default mirrors provision_composio().
        self.composio_registry_file = pathlib.Path(
            os.environ.get(
                "HERMES_COMPOSIO_REGISTRY_FILE",
                str(self.secrets_dir.parent / "composio" / "runtime-registry.json"),
            )
        )
        self._next_archive_sweep = 0.0

    # ------------------------------------------------------------------ queue

    def claim(self, bridge: Any) -> dict[str, Any] | None:
        try:
            rows = bridge.rest(
                "personal_offboardings",
                query=[
                    ("select", "id,organization_id,user_id,runtime_id,status,steps"),
                    ("status", "eq.pending"),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
        except Exception as error:  # noqa: BLE001 - any claim failure must not stall the loop
            status = getattr(error, "status", None)
            if status == 404:
                return None
            print(f"offboarding_claim_failed status={status}", flush=True)
            return None
        if not rows:
            return None
        row = rows[0]
        timestamp = iso_now()
        claimed = bridge.rest(
            "personal_offboardings",
            method="PATCH",
            query=[("id", f"eq.{row['id']}"), ("status", "eq.pending"), ("claimed_by", "is.null")],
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
        return claimed[0] if claimed else None

    def _record(self, bridge: Any, row: dict[str, Any], step: str, state: str) -> None:
        steps = dict(row.get("steps") or {})
        steps[step] = state
        row["steps"] = steps
        bridge.rest(
            "personal_offboardings",
            method="PATCH",
            query=[("id", f"eq.{row['id']}")],
            payload={"steps": steps, "current_step": step, "updated_at": iso_now()},
            prefer="return=minimal",
        )

    # ------------------------------------------------------------- container io

    def _container_ref(self, bridge: Any, runtime: Any, row: dict[str, Any]) -> str | None:
        runtime_id = row.get("runtime_id")
        if not isinstance(runtime_id, str) or not _UUID_RE.match(runtime_id):
            return None
        target = runtime.targets.get(runtime_id)
        if target is not None and target.container_ref:
            return target.container_ref
        # The targets entry may already be gone (retry after remove_target);
        # fall back to the control-plane row.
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

    def _docker(self, args: list[str], timeout: int = 60, stdin: str | None = None):
        return subprocess.run(
            [self.docker_bin, *args],
            check=False, capture_output=True, text=True, input=stdin, timeout=timeout,
        )

    def _container_exists(self, container: str) -> bool:
        completed = self._docker(["inspect", "--format", "{{.Id}}", container])
        return completed.returncode == 0

    # ------------------------------------------------------------------- steps

    def _step_archive(self, row: dict[str, Any], container: str | None) -> tuple[str, str | None]:
        if container is None or not self._container_exists(container):
            return "skipped_no_container", None
        offboarding_id = str(row["id"])
        if not _UUID_RE.match(offboarding_id):
            raise OffboardingStepError("archive", "invalid offboarding id")
        self.archive_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.key_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        key_path = self.key_dir / f"{offboarding_id}.key"
        if not key_path.exists():
            descriptor = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(secrets.token_hex(32))
        archive_path = self.archive_dir / f"{offboarding_id}.tar.gz.enc"
        # docker cp emits a tar stream and works on stopped containers too.
        pipeline = (
            "set -o pipefail; "
            f"{self.docker_bin} cp {container}:/opt/data - "
            f"| gzip | openssl enc -aes-256-cbc -pbkdf2 -pass file:{key_path} -out {archive_path}"
        )
        completed = subprocess.run(
            ["bash", "-c", pipeline], check=False, capture_output=True, text=True, timeout=900,
        )
        if completed.returncode != 0 or not archive_path.exists() or archive_path.stat().st_size == 0:
            raise OffboardingStepError("archive", f"archive pipeline failed: {completed.stderr[:160]}")
        os.chmod(archive_path, 0o600)
        expires = (datetime.now(UTC) + timedelta(days=ARCHIVE_RETENTION_DAYS)).isoformat().replace(
            "+00:00", "Z"
        )
        return "done", expires

    def _step_remove_container(self, container: str | None) -> str:
        if container is None:
            return "skipped_no_container"
        # A personal runtime is a compose project with sidecars (tool gateway,
        # agent registry) — removing only the main container leaves a gateway
        # holding OAuth client config running forever. Remove every container
        # in the project, found via the compose label; fall back to the single
        # named container when the label is unavailable.
        project = self._docker(
            ["inspect", "--format", "{{index .Config.Labels \"com.docker.compose.project\"}}", container]
        )
        removed_any = False
        project_name = project.stdout.strip() if project.returncode == 0 else ""
        if project_name and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", project_name):
            listed = self._docker(
                ["ps", "-a", "--format", "{{.Names}}",
                 "--filter", f"label=com.docker.compose.project={project_name}"]
            )
            for name in listed.stdout.split():
                if _CONTAINER_RE.match(name):
                    self._docker(["rm", "-f", name], timeout=90)
                    removed_any = True
        if not removed_any:
            completed = self._docker(["rm", "-f", container], timeout=90)
            if completed.returncode != 0 and "No such container" not in completed.stderr:
                raise OffboardingStepError("remove_container", completed.stderr[:160])
        self._remove_secrets_file(container)
        return "done"

    def _remove_secrets_file(self, container: str) -> None:
        """The compose env_file holds the runtime's API key; retire it too."""
        match = re.fullmatch(r"hermes-personal-(u-[0-9a-f]{16})-personal-\d+", container)
        if not match:
            return
        (self.secrets_dir / f"{match.group(1)}-personal.env").unlink(missing_ok=True)

    def _step_remove_composio(self, row: dict[str, Any]) -> str | None:
        """Retire the runtime's Composio broker credential material.

        Deletes secrets/{slug}-composio.env (the tool-gateway sidecar's env —
        the sidecar container itself is already gone: remove_container tears
        down the whole compose project by label, which includes anything the
        compose.personal-composio.yaml overlay attached, so there is no
        separate compose invocation state to scrub) and drops the runtime's
        entry from composio/runtime-registry.json under the provisioner's
        flock so a concurrent provision cannot be lost.

        Returns None when the runtime has no Composio material at all, so the
        step is not recorded for non-Composio retirements. Hub-side remote
        revocation (lib/composio/offboarding.ts) runs before this per the
        module docstring; this step only kills host-side credentials.
        """
        user_id = row.get("user_id")
        secret_file: pathlib.Path | None = None
        if isinstance(user_id, str) and _UUID_RE.match(user_id):
            slug = "u-" + hashlib.sha256(user_id.encode()).hexdigest()[:16]
            secret_file = self.secrets_dir / f"{slug}-composio.env"
        registry_path = self.composio_registry_file
        had_secret = secret_file is not None and secret_file.exists()
        if not had_secret and not registry_path.is_file():
            return None

        if secret_file is not None:
            secret_file.unlink(missing_ok=True)
        if not registry_path.is_file():
            return "done_no_registry"

        # Same lock discipline as the provisioner's update_composio_registry.
        lock_path = registry_path.parent / ".registry.lock"
        with lock_path.open("a+", encoding="utf-8") as lock:
            try:
                os.chmod(lock_path, 0o600)
            except OSError:
                pass
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                registry = json.loads(registry_path.read_text(encoding="utf-8"))
                if not isinstance(registry, dict) or not isinstance(
                    registry.get("runtimes"), dict
                ):
                    raise ValueError("registry root is not {'runtimes': {...}}")
            except (json.JSONDecodeError, ValueError, UnicodeDecodeError) as error:
                # Fail safe: never let a corrupt registry block retirement,
                # and never guess at rewriting it — quarantine for a human.
                backup = registry_path.with_name(
                    f"{registry_path.name}.corrupt-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}"
                )
                os.replace(registry_path, backup)
                print(
                    "composio_registry_malformed "
                    f"backup={backup.name} detail={type(error).__name__}",
                    flush=True,
                )
                return "skipped_registry_malformed"
            runtimes = registry["runtimes"]
            runtime_id = row.get("runtime_id")
            if not isinstance(runtime_id, str) or runtime_id not in runtimes:
                return "done_not_registered" if had_secret else "skipped_not_registered"
            del runtimes[runtime_id]
            descriptor, temporary = tempfile.mkstemp(
                dir=registry_path.parent, prefix=f".{registry_path.name}-"
            )
            try:
                os.fchmod(descriptor, 0o600)
                with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                    handle.write(
                        json.dumps(
                            {"runtimes": runtimes}, separators=(",", ":"), sort_keys=True
                        )
                        + "\n"
                    )
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, registry_path)
            except BaseException:
                try:
                    os.unlink(temporary)
                except FileNotFoundError:
                    pass
                raise
        return "done"

    def _step_remove_target(self, row: dict[str, Any]) -> str:
        runtime_id = row.get("runtime_id")
        if not isinstance(runtime_id, str) or not self.targets_file:
            return "skipped_no_runtime"
        path = pathlib.Path(self.targets_file)
        if not path.is_file():
            return "skipped_no_targets_file"
        targets = json.loads(path.read_text(encoding="utf-8"))
        if runtime_id not in targets:
            return "skipped_not_present"
        del targets[runtime_id]
        descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
        try:
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(json.dumps(targets, separators=(",", ":"), sort_keys=True) + "\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
        except BaseException:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
            raise
        return "done"

    # --------------------------------------------------------- retention sweep

    def expire_due(self, bridge: Any) -> None:
        """Delete archives past their retention stamp (self-throttled).

        The archive and its key live in separate host directories; both are
        destroyed together and the row is marked archive_deleted_at so a
        rerun never touches them again. Rows that still have files are
        processed at most once per sweep interval.
        """
        now = time.monotonic()
        if now < self._next_archive_sweep:
            return
        self._next_archive_sweep = now + ARCHIVE_SWEEP_INTERVAL_SECONDS
        try:
            rows = bridge.rest(
                "personal_offboardings",
                query=[
                    ("select", "id"),
                    ("status", "eq.done"),
                    ("archive_expires_at", f"lt.{iso_now()}"),
                    ("archive_deleted_at", "is.null"),
                    ("limit", "50"),
                ],
            )
        except Exception as error:  # noqa: BLE001 - a failed sweep must not stall the loop
            status = getattr(error, "status", None)
            print(f"archive_sweep_claim_failed status={status}", flush=True)
            return
        for entry in rows or []:
            offboarding_id = str(entry.get("id") or "")
            if not _UUID_RE.match(offboarding_id):
                continue
            removed = False
            for path in (
                self.archive_dir / f"{offboarding_id}.tar.gz.enc",
                self.key_dir / f"{offboarding_id}.key",
            ):
                if not path.exists():
                    continue
                try:
                    path.unlink()
                    removed = True
                except OSError as error:
                    print(
                        f"archive_sweep_unlink_failed id={offboarding_id} "
                        f"path={path.name} errno={error.errno}",
                        flush=True,
                    )
            if not removed:
                continue
            bridge.rest(
                "personal_offboardings",
                method="PATCH",
                query=[("id", f"eq.{offboarding_id}")],
                payload={"archive_deleted_at": iso_now(), "updated_at": iso_now()},
                prefer="return=minimal",
            )
            print(f"archive_sweep id={offboarding_id} status=deleted", flush=True)

    # ----------------------------------------------------------------- process

    def process(self, bridge: Any, runtime: Any, row: dict[str, Any]) -> bool:
        """Run remaining steps; True means the targets file changed (rebind)."""
        steps = dict(row.get("steps") or {})
        container = self._container_ref(bridge, runtime, row)
        targets_changed = False

        def pending(step: str) -> bool:
            state = str(steps.get(step, ""))
            return not (state.startswith("done") or state.startswith("skipped"))

        try:
            if pending("archive"):
                state, expires = self._step_archive(row, container)
                self._record(bridge, row, "archive", state)
                if expires:
                    bridge.rest(
                        "personal_offboardings",
                        method="PATCH",
                        query=[("id", f"eq.{row['id']}")],
                        payload={"archive_expires_at": expires, "updated_at": iso_now()},
                        prefer="return=minimal",
                    )
            if pending("remove_container"):
                self._record(bridge, row, "remove_container", self._step_remove_container(container))
            if pending("remove_composio"):
                # None means "no Composio material" — nothing to record, and
                # re-checking on retry is free and idempotent.
                composio_state = self._step_remove_composio(row)
                if composio_state is not None:
                    self._record(bridge, row, "remove_composio", composio_state)
            if pending("remove_target"):
                state = self._step_remove_target(row)
                self._record(bridge, row, "remove_target", state)
                targets_changed = state == "done"
            bridge.rest(
                "rpc/complete_personal_offboarding",
                method="POST",
                payload={"target_offboarding_id": row["id"]},
            )
            print(f"offboarding={row['id']} status=done", flush=True)
        except BaseException as error:
            step = error.step if isinstance(error, OffboardingStepError) else "unknown"
            code = re.sub(r"[^a-z0-9_]", "_", f"{step}_failed".lower())[:80]
            try:
                bridge.rest(
                    "personal_offboardings",
                    method="PATCH",
                    query=[("id", f"eq.{row['id']}")],
                    payload={
                        "status": "failed", "error_code": code,
                        "current_step": step if step in STEPS else None,
                        "updated_at": iso_now(),
                    },
                    prefer="return=minimal",
                )
            except BaseException:
                pass
            detail = re.sub(r"[^\x20-\x7e]", "?", str(error))[:240]
            print(
                f"offboarding={row['id']} status=failed step={step} "
                f"type={type(error).__name__} detail={detail}",
                flush=True,
            )
        return targets_changed
