"""Know Yourself import jobs: the worker half of the personal archive import.

The Hub stages the user's official AI-chat export files under
<upload dir>/<user_id>/<job_id>/ and inserts a personal_import_jobs row
(status 'uploaded'). This module:

  1. claims 'uploaded' rows (and 'archived' rows carrying a distill re-run
     request) whose runtime this worker serves,
  2. docker-cps the staged files and the personal_import/ package into the
     owner's personal container,
  3. runs `python3 -m personal_import archive …` with data dir
     /opt/data/knowyourself, then `distill --engine anthropic
     --policy <row.sensitivity_policy>`,
  4. while a stage runs, mirrors <job-dir>/progress.json (docker exec cat)
     into the row's progress jsonb every few seconds — renewing the lease on
     the same tick — and walks status archiving→archived→distilling→done,
  5. on failure marks the row 'failed' with a short error; the importer is
     idempotent, so a re-run request simply re-claims the row and resumes
     (re-archiving from staging when the archive stage never completed).

Model credentials: the distill engine defaults to the OpenAI/Responses engine
so distillation runs through the model-gateway on the same company Codex
credential the runtime already uses (OPENAI_BASE_URL + OPENAI_API_KEY live in
the container env). Set HERMES_PERSONAL_IMPORT_ENGINE=anthropic to go back to
the Anthropic Messages engine; in that mode ANTHROPIC_BASE_URL /
ANTHROPIC_API_KEY from the worker environment are passed through docker exec
via a 0600 --env-file (never on the command line — see CLAUDE.md); otherwise
the container's own environment is left to provide them.
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import subprocess
import tempfile
import time
from datetime import UTC, datetime, timedelta
from typing import Any

DATA_DIR = "/opt/data/knowyourself"
HUB_DIR = "/opt/data/.hub"
STAGING_DIR = f"{DATA_DIR}/staging"
JOBS_DIR = f"{DATA_DIR}/jobs"
# The agent's own UID inside the runtime container (same as the MCP helper):
# the importer must write databases the in-container search can read back.
AGENT_USER = "10000:10000"
LEASE_MINUTES = 20
# Distillation model selection (Extractor + Curator calls):
#  1. the owner's connected DeepSeek key (cheap, private), or
#  2. the company's cheapest Codex tier, so every user — even one with no
#     BYO key — can still distil. The legacy HERMES_IMPORT_MODEL default
#     (bare "gpt-5.6-terra") was not routable from personal runtimes: the
#     gateway sent it to the owner's DeepSeek upstream, which rejected it
#     with 400, and keyless users got 503 (2026-08-09).
DISTILL_FALLBACK_MODEL = "openai-codex/gpt-5.6-luna"
DISTILL_DEEPSEEK_PROVIDER = "deepseek"

_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_CREDENTIAL_ENV = ("ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY")


def iso_now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _lease() -> str:
    return (datetime.now(UTC) + timedelta(minutes=LEASE_MINUTES)).isoformat().replace("+00:00", "Z")


def _sanitize(text: str, cap: int = 600) -> str:
    return re.sub(r"[^\x20-\x7e]", "?", " ".join(text.split()))[:cap]


def _final_json(stdout: str) -> dict[str, Any]:
    """Parse the CLI's trailing summary, which json.dump writes indented.

    Progress lines are single-line JSON objects; the final summary is the last
    top-of-line '{' in the output, so scan candidates from the end.
    """
    for match in reversed(list(re.finditer(r"^\{", stdout, re.MULTILINE))):
        try:
            payload = json.loads(stdout[match.start():])
        except json.JSONDecodeError:
            continue
        if isinstance(payload, dict):
            return payload
    raise RuntimeError("The importer returned no JSON summary")


class PersonalImportJobHandler:
    """Claims and drives personal_import_jobs rows for the runtimes we serve."""

    def __init__(self) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self.package_source = pathlib.Path(__file__).resolve().parent / "personal_import"
        self.staging_root = pathlib.Path(
            os.environ.get("HERMES_PERSONAL_IMPORT_UPLOAD_DIR", "/home/hermes/runtimes/uploads")
        )
        self.engine = os.environ.get("HERMES_PERSONAL_IMPORT_ENGINE", "openai")
        self.import_model = os.environ.get("HERMES_IMPORT_MODEL", "").strip()
        self.poll_seconds = max(1.0, float(os.environ.get("HERMES_PERSONAL_IMPORT_POLL_SECONDS", "3")))
        self.archive_timeout = float(os.environ.get("HERMES_PERSONAL_IMPORT_ARCHIVE_TIMEOUT", "3600"))
        self.distill_timeout = float(os.environ.get("HERMES_PERSONAL_IMPORT_DISTILL_TIMEOUT", "21600"))
        self.parallel = max(1, int(os.environ.get("HERMES_PERSONAL_IMPORT_PARALLEL", "4")))
        self.sleep = time.sleep

    # ------------------------------------------------------------------ queue

    def _reap(self, bridge: Any) -> None:
        """Fail our own import leases that ran out (worker restart mid-run)."""
        try:
            bridge.rest(
                "personal_import_jobs",
                method="PATCH",
                query=[
                    ("status", "in.(archiving,distilling)"),
                    ("claimed_by", f"eq.{bridge.user_id}"),
                    ("lease_expires_at", f"lt.{iso_now()}"),
                ],
                payload={"error": "worker_timeout", "status": "failed", "updated_at": iso_now()},
                prefer="return=minimal",
            )
        except Exception:  # noqa: BLE001 - reaping must never stall the poll loop
            pass

    def claim(self, bridge: Any) -> dict[str, Any] | None:
        self._reap(bridge)
        try:
            rows = bridge.rest(
                "personal_import_jobs",
                query=[
                    (
                        "select",
                        "id,organization_id,user_id,runtime_id,status,sensitivity_policy,"
                        "staging_path,progress,counts",
                    ),
                    ("runtime_id", f"in.({','.join(bridge.runtime_ids)})"),
                    (
                        "or",
                        "(status.eq.uploaded,"
                        "and(status.eq.archived,progress->>request_distill.eq.true))",
                    ),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
        except Exception as error:  # noqa: BLE001 - table may not exist yet on this env
            status = getattr(error, "status", None)
            if status != 404:
                print(f"personal_import_claim_failed status={status}", flush=True)
            return None
        if not rows:
            return None
        row = rows[0]
        previous_status = str(row.get("status") or "")
        next_status = "archiving" if previous_status == "uploaded" else "distilling"
        timestamp = iso_now()
        claimed = bridge.rest(
            "personal_import_jobs",
            method="PATCH",
            query=[
                ("id", f"eq.{row['id']}"),
                ("status", f"eq.{previous_status}"),
                ("claimed_by", "is.null"),
            ],
            payload={
                "claimed_at": timestamp,
                "claimed_by": bridge.user_id,
                "error": None,
                "lease_expires_at": _lease(),
                "status": next_status,
                "updated_at": timestamp,
            },
            prefer="return=representation",
        )
        if not claimed:
            return None
        job = claimed[0]
        job["_previous_status"] = previous_status
        return job

    # ------------------------------------------------------------- container io

    def _docker(self, args: list[str], timeout: float = 120) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [self.docker_bin, *args],
            check=False, capture_output=True, text=True, timeout=timeout,
        )

    def _container(self, runtime: Any, row: dict[str, Any]) -> str:
        runtime_id = str(row.get("runtime_id") or "")
        target = runtime.targets.get(runtime_id)
        if target is None or not getattr(target, "container_ref", None):
            raise RuntimeError("No personal container is registered for this runtime")
        return str(target.container_ref)

    def _must(self, completed: subprocess.CompletedProcess[str], action: str) -> None:
        if completed.returncode != 0:
            raise RuntimeError(f"{action} failed: {_sanitize(completed.stderr, 240)}")

    def _install_package(self, container: str) -> None:
        """Copy the importer package into the container, fresh every run.

        The package ships with the worker (sibling directory of this module);
        copying on every claim means an updated worker never runs a job with a
        stale in-container copy.
        """
        if not self.package_source.is_dir():
            raise RuntimeError("personal_import package directory is missing on the worker host")
        self._must(
            self._docker(["exec", "--user", "0:0", container,
                          "mkdir", "-p", HUB_DIR, DATA_DIR, JOBS_DIR, STAGING_DIR]),
            "Preparing the import directories",
        )
        # Directory itself must be traversable by the agent uid; the files
        # inside keep their root ownership (0500/0644) on purpose.
        self._must(
            self._docker(["exec", "--user", "0:0", container,
                          "chown", AGENT_USER, HUB_DIR]),
            "Fixing import directory ownership",
        )
        self._must(
            self._docker(["cp", str(self.package_source), f"{container}:{HUB_DIR}/"]),
            "Installing the importer package",
        )
        self._must(
            self._docker(["exec", "--user", "0:0", container, "chown", "-R", AGENT_USER,
                          f"{HUB_DIR}/personal_import", DATA_DIR]),
            "Fixing import directory ownership",
        )

    def _stage_inputs(self, container: str, row: dict[str, Any]) -> list[str]:
        """docker cp the staged upload files in; return their container paths."""
        staging_path = str(row.get("staging_path") or "")
        host_dir = pathlib.Path(staging_path)
        try:
            host_dir.resolve().relative_to(self.staging_root.resolve())
        except ValueError:
            raise RuntimeError("Import staging path is outside the upload directory") from None
        if not host_dir.is_dir():
            raise RuntimeError("The uploaded files are no longer on the worker host — upload again")
        names = sorted(entry.name for entry in host_dir.iterdir() if entry.is_file())
        if not names:
            raise RuntimeError("The upload directory is empty — upload again")
        job_staging = f"{STAGING_DIR}/{row['id']}"
        self._must(
            self._docker(["exec", "--user", "0:0", container, "mkdir", "-p", job_staging]),
            "Preparing the staging directory",
        )
        self._must(
            self._docker(["cp", f"{host_dir}/.", f"{container}:{job_staging}/"], timeout=1800),
            "Copying the export files into the container",
        )
        self._must(
            self._docker(["exec", "--user", "0:0", container, "chown", "-R", AGENT_USER, job_staging]),
            "Fixing staging ownership",
        )
        return [f"{job_staging}/{name}" for name in names]

    # ---------------------------------------------------------------- progress

    def _patch(self, bridge: Any, job_id: str, payload: dict[str, Any]) -> None:
        payload = {**payload, "updated_at": iso_now()}
        bridge.rest(
            "personal_import_jobs",
            method="PATCH",
            query=[("id", f"eq.{job_id}")],
            payload=payload,
            prefer="return=minimal",
        )

    def _mirror_progress(self, bridge: Any, row: dict[str, Any], container: str, job_dir: str) -> None:
        """Relay progress.json to the row; every tick also renews the lease."""
        try:
            completed = self._docker(["exec", container, "cat", f"{job_dir}/progress.json"], timeout=15)
            if completed.returncode != 0:
                return
            progress = json.loads(completed.stdout)
            if not isinstance(progress, dict):
                return
            self._patch(bridge, str(row["id"]), {"lease_expires_at": _lease(), "progress": progress})
        except Exception:  # noqa: BLE001 - a missed tick must not kill the stage
            pass

    def _credential_env_file(self) -> Any:
        """0600 temp env file for docker exec --env-file, or None.

        Values never appear in the argv (shell history / process listings);
        only the file path does.
        """
        values = {name: os.environ.get(name, "").strip() for name in _CREDENTIAL_ENV}
        if not any(values.values()):
            return None
        handle = tempfile.NamedTemporaryFile("w", prefix="hermes-import-env-", suffix=".env")
        os.chmod(handle.name, 0o600)
        for name, value in values.items():
            if value:
                handle.write(f"{name}={value}\n")
        handle.flush()
        return handle

    def _run_stage(
        self,
        bridge: Any,
        row: dict[str, Any],
        container: str,
        job_dir: str,
        command: list[str],
        timeout: float,
        stage: str,
    ) -> dict[str, Any]:
        """Run one importer stage, mirroring progress while it works."""
        with tempfile.TemporaryFile("w+") as out_file, tempfile.TemporaryFile("w+") as err_file:
            process = subprocess.Popen(command, stdout=out_file, stderr=err_file, text=True)
            deadline = time.monotonic() + timeout
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    process.kill()
                    process.wait(timeout=30)
                    raise RuntimeError(f"The {stage} stage timed out")
                self.sleep(self.poll_seconds)
                self._mirror_progress(bridge, row, container, job_dir)
            self._mirror_progress(bridge, row, container, job_dir)
            out_file.seek(0)
            stdout = out_file.read()
            err_file.seek(0)
            stderr = err_file.read()
        if process.returncode != 0:
            raise RuntimeError(
                f"The {stage} stage failed rc={process.returncode}: {_sanitize(stderr, 400)}"
            )
        return _final_json(stdout)

    # ------------------------------------------------------------------ stages

    def _exec_prefix(self, container: str, env_file: str | None = None) -> list[str]:
        command = [self.docker_bin, "exec", "--user", AGENT_USER,
                   "--env", f"PYTHONPATH={HUB_DIR}"]
        if env_file:
            command.extend(["--env-file", env_file])
        command.append(container)
        return command

    def _run_archive(
        self, bridge: Any, row: dict[str, Any], container: str, job_dir: str, inputs: list[str]
    ) -> dict[str, Any]:
        command = [
            *self._exec_prefix(container),
            "python3", "-m", "personal_import", "archive",
            *inputs,
            "--data-dir", DATA_DIR,
            "--job-dir", job_dir,
        ]
        summary = self._run_stage(
            bridge, row, container, job_dir, command, self.archive_timeout, "archive"
        )
        counts = summary.get("counts")
        sources = summary.get("sources")
        self._patch(bridge, str(row["id"]), {
            "counts": counts if isinstance(counts, dict) else {},
            "lease_expires_at": _lease(),
            "sources": sources if isinstance(sources, list) else [],
            "status": "archived",
        })
        row["counts"] = counts if isinstance(counts, dict) else {}
        return summary

    def _run_distill(
        self, bridge: Any, row: dict[str, Any], container: str, job_dir: str
    ) -> dict[str, Any]:
        policy = row.get("sensitivity_policy")
        if policy not in ("strict", "personal"):
            policy = "strict"
        self._patch(bridge, str(row["id"]), {"lease_expires_at": _lease(), "status": "distilling"})
        env_file = self._credential_env_file()
        try:
            command = [
                *self._exec_prefix(container, env_file.name if env_file else None),
                "python3", "-m", "personal_import", "distill",
                "--data-dir", DATA_DIR,
                "--job-dir", job_dir,
                "--job-id", str(row["id"]),
                "--policy", str(policy),
                "--actor-id", str(row["user_id"]),
                "--engine", self.engine,
            ]
            command += ["--model", self._resolve_distill_model(bridge, row)]
            command += ["--parallel", str(self.parallel)]
            return self._run_stage(
                bridge, row, container, job_dir, command, self.distill_timeout, "distill"
            )
        finally:
            if env_file:
                env_file.close()

    def _run_supersede(
        self, bridge: Any, row: dict[str, Any], container: str
    ) -> None:
        """Zep-style contradiction pass: newer facts supersede older ones.

        Best-effort by design — a failure here must never fail the import.
        The old facts are marked ``superseded`` with ``valid_to`` set to the
        new fact's observation time; nothing is deleted.
        """
        env_file = self._credential_env_file()
        try:
            # _docker() prepends docker_bin, so build the argv from the exec
            # subcommand on (same pattern as _sync_memory; _exec_prefix would
            # produce a double "docker docker exec").
            command = [
                "exec", "--user", AGENT_USER,
                "--env", f"PYTHONPATH={HUB_DIR}",
            ]
            if env_file:
                command += ["--env-file", env_file.name]
            command += [
                container,
                "python3", "-m", "personal_import", "supersede",
                "--data-dir", DATA_DIR,
                "--job-id", str(row["id"]),
                "--engine", self.engine,
                "--model", self._resolve_distill_model(bridge, row),
                "--max-pairs", "200",
            ]
            completed = self._docker(command, timeout=1800)
            if completed.returncode != 0:
                print(
                    f"personal_import_supersede_failed rc={completed.returncode} "
                    f"detail={_sanitize(completed.stderr, 200)}",
                    flush=True,
                )
                return
            print(
                f"personal_import_supersede {_sanitize(completed.stdout, 300)}",
                flush=True,
            )
        except BaseException as error:  # noqa: BLE001 - advisory pass
            print(
                f"personal_import_supersede_failed type={type(error).__name__} "
                f"detail={_sanitize(str(error), 200)}",
                flush=True,
            )
        finally:
            if env_file:
                env_file.close()

    def _resolve_distill_model(self, bridge: Any, row: dict[str, Any]) -> str:
        """Pick the model for the importer's Extractor/Curator calls.

        Prefers the owner's connected DeepSeek key ONLY when the personal
        workspace is actually routed to it (workspace_model_preferences
        model_source=personal). A connected-but-not-yet-routed key would
        otherwise send a DeepSeek model down the company route and every
        extractor call would 400 at the Codex upstream. Falls back to the
        company's cheapest Codex tier so keyless users still distil.
        """
        try:
            user_id = str(row.get("user_id") or "")
            organization_id = str(row.get("organization_id") or "")
            if user_id and organization_id:
                prefs = bridge.rest(
                    "workspace_model_preferences",
                    query=[
                        ("select", "model_source,personal_model_connection_id"),
                        ("user_id", f"eq.{user_id}"),
                        ("organization_id", f"eq.{organization_id}"),
                        ("workspace_mode", "eq.personal"),
                        ("limit", "1"),
                    ],
                )
                pref = prefs[0] if prefs else {}
                connection_id = (
                    pref.get("personal_model_connection_id")
                    if pref.get("model_source") == "personal"
                    else None
                )
                if connection_id:
                    rows = bridge.rest(
                        "model_connections",
                        query=[
                            ("id", f"eq.{connection_id}"),
                            ("user_id", f"eq.{user_id}"),
                            ("organization_id", f"eq.{organization_id}"),
                            ("provider", f"eq.{DISTILL_DEEPSEEK_PROVIDER}"),
                            ("status", "eq.connected"),
                            ("limit", "1"),
                        ],
                    )
                    for entry in rows or []:
                        model = entry.get("default_model") if isinstance(entry, dict) else None
                        if isinstance(model, str) and model.strip():
                            return model.strip()
        except Exception:  # noqa: BLE001 - model resolution must never block distillation
            pass
        # Admin override is honored only as a routable company model id; the
        # legacy bare "gpt-5.6-terra" cannot route from a personal runtime.
        if self.import_model and self.import_model.startswith("openai-codex/"):
            return self.import_model
        return DISTILL_FALLBACK_MODEL

    def _sync_memory(self, container: str) -> int:
        """Refresh the distilled-memory index next to the store.

        Distilled facts stay in memory.db — never in Hermes' per-turn
        MEMORY.md (that file is injected into every conversation, so dumping
        archives into it blows the context budget). Instead we (re)generate
        DISTILLED-INDEX.md: a compact by-kind summary the agent can consult,
        then search archive.db/memory.db for details. Best-effort.
        """
        # The store may be root-owned on a fresh volume; make it writable.
        self._docker(
            ["exec", "--user", "0:0", container,
             "chown", "-R", AGENT_USER, DATA_DIR],
            timeout=30,
        )
        # _exec_prefix already includes docker_bin; _docker() prepends it
        # again, so build the argv from the exec subcommand on (double
        # "docker docker exec" made sync-memory fail with rc=125 for every
        # import and silently skipped MEMORY.md syncing).
        command = [
            "exec", "--user", AGENT_USER,
            "--env", f"PYTHONPATH={HUB_DIR}",
            container,
            "python3", "-m", "personal_import", "sync-memory",
            "--data-dir", DATA_DIR,
            "--index-file", f"{DATA_DIR}/DISTILLED-INDEX.md",
        ]
        completed = self._docker(command, timeout=60)
        if completed.returncode != 0:
            print(
                f"personal_import_sync_memory_failed rc={completed.returncode} "
                f"detail={_sanitize(completed.stderr, 200)}",
                flush=True,
            )
            return 0
        try:
            payload = json.loads(completed.stdout or "{}")
            return int(payload.get("indexed") or 0)
        except (ValueError, TypeError):
            return 0

    # ----------------------------------------------------------------- process

    def process(self, bridge: Any, runtime: Any, row: dict[str, Any]) -> None:
        job_id = str(row.get("id") or "")
        try:
            if not _UUID_RE.match(job_id):
                raise RuntimeError("Import job id is not a UUID")
            container = self._container(runtime, row)
            self._install_package(container)
            job_dir = f"{JOBS_DIR}/{job_id}"

            fresh = row.get("_previous_status", "uploaded") == "uploaded"
            counts = row.get("counts")
            archived_before = isinstance(counts, dict) and bool(counts)
            if fresh or not archived_before:
                # A re-run whose archive stage never completed heals itself by
                # re-archiving from staging (the importer upserts, so this is
                # safe to repeat).
                if not fresh:
                    self._patch(bridge, job_id, {"lease_expires_at": _lease(), "status": "archiving"})
                inputs = self._stage_inputs(container, row)
                self._run_archive(bridge, row, container, job_dir, inputs)
            totals = self._run_distill(bridge, row, container, job_dir)
            facts = totals.get("facts_retained")
            self._run_supersede(bridge, row, container)
            self._sync_memory(container)
            self._patch(bridge, job_id, {
                "error": None,
                "facts_retained": facts if isinstance(facts, int) and facts >= 0 else 0,
                "lease_expires_at": None,
                "status": "done",
            })
        except BaseException as error:
            detail = _sanitize(str(error)) or type(error).__name__
            try:
                self._patch(bridge, job_id, {
                    "error": detail,
                    "lease_expires_at": None,
                    "status": "failed",
                })
            except BaseException:
                pass
            print(
                f"personal_import_job={job_id} status=failed "
                f"type={type(error).__name__} detail={detail[:320]}",
                flush=True,
            )
