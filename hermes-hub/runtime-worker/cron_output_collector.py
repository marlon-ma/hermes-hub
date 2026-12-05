"""Copy scheduled-run output out of Personal runtimes into a host-readable outbox.

A cron job inside a runtime writes its result to
``/opt/data/cron/output/<job_id>/<timestamp>.md``. That directory is mode 0700
owned by the rootless-Docker subuid, so neither the Hub nor this worker can read
it from the host — ``sudo -u hermes ls`` on it is "Permission denied". The
runtime's own cron HTTP API is not an option either: the container runs
``gateway run`` and the cron routes are mounted on the full ``web_server``, so
``/api/cron/*`` is 404 on that process.

``docker exec`` is the only way in, and this worker is the only component that
holds ``DOCKER_HOST``. Without this step a scheduled agent runs, succeeds, writes
its output, and nobody can ever reach it.

The outbox mirrors the shape the Hub already relies on for
``runtime-targets.json``: a private file tree on the host that server-side code
reads directly. Scheduled output is model-generated prose about the person's own
data, so it stays on the host — it must not travel through Supabase.

Set ``HERMES_CRON_OUTBOX_DIR`` to enable. Unset, collection is skipped entirely.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Iterable, Protocol
from native_scope import ProfileScope, PIN_DIRECTORY_SCRIPT

# Everything below is read out of a container the agent can write to, so every
# name that becomes a host path is matched against a whitelist rather than
# sanitised. A job id is the runtime's own 12-hex handle; a run file is the
# timestamp format the scheduler writes.
JOB_ID_PATTERN = re.compile(r"\A[0-9a-f]{6,64}\Z")
RUN_NAME_PATTERN = re.compile(r"\A\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.md\Z")

# A single run is one model response. 512 KiB is far above anything a digest
# produces and far below anything that threatens the 49 GiB free on the pilot.
MAX_RUN_BYTES = 512 * 1024
# Kept per job. The runtime keeps its own copies; this is a display cache.
DEFAULT_KEEP_RUNS = 20

# Listing runs as JSON rather than parsing `find` output: the filenames are
# untrusted and a newline in one would desynchronise a line-based reader.
_LIST_SCRIPT = PIN_DIRECTORY_SCRIPT + """
import json
root = "/opt/data/cron/output"
out = {}
try:
    root_fd = pin_directory(root)
except FileNotFoundError:
    root_fd = None
if root_fd is not None:
    for job in sorted(os.listdir(root_fd))[:200]:
        if not stat.S_ISDIR(os.stat(job, dir_fd=root_fd, follow_symlinks=False).st_mode): continue
        job_fd = os.open(job, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
        try:
            out[job] = [name for name in sorted(os.listdir(job_fd))[-50:]
                        if stat.S_ISREG(os.stat(name, dir_fd=job_fd, follow_symlinks=False).st_mode)]
        finally:
            os.close(job_fd)
# The output file alone cannot distinguish a scheduled run from a repair's
# manual verification. Copy only execution provenance, never its prompt/body.
import sqlite3
from datetime import datetime, timezone
metadata = {}
try:
    db = root.rsplit("/", 1)[0] + "/executions.db"
    if not stat.S_ISREG(os.stat(db, follow_symlinks=False).st_mode): raise ValueError("Unsafe execution store")
    con = sqlite3.connect("file:" + db + "?mode=ro", uri=True, timeout=2)
    rows = con.execute("SELECT job_id,source,status,started_at,finished_at FROM executions ORDER BY COALESCE(finished_at,started_at) DESC LIMIT 2000").fetchall()
    con.close()
    for job, source, status, started, finished in rows:
        try:
            finished_at = datetime.fromisoformat(finished.replace("Z", "+00:00")).timestamp() if finished else datetime.now(timezone.utc).timestamp()
            started_at = datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp()
            for name in out.get(job, []):
                try: stamp = os.stat(os.path.join(root, job, name), follow_symlinks=False).st_mtime
                except OSError: continue
                if started_at <= stamp <= finished_at:
                    candidates = metadata.setdefault(job, {})
                    if name in candidates:
                        candidates[name] = {"source": "ambiguous", "status": "unknown"}
                    else:
                        candidates[name] = {"source": source, "status": status, "finished_at": finished}
        except (ValueError, TypeError, AttributeError): continue
except (OSError, ValueError, sqlite3.Error):
    metadata = {}
out["__notification_sources__"] = metadata
print(json.dumps(out))
"""


class RuntimeTargetLike(Protocol):
    runtime_id: str
    container_ref: str | None


class CronCollectionError(RuntimeError):
    """A runtime could not be collected from. Never fatal to the worker loop."""


class CronOutputCollector:
    def __init__(
        self,
        outbox_root: str | os.PathLike[str] | None = None,
        *,
        keep_runs: int = DEFAULT_KEEP_RUNS,
        timeout: float = 30.0,
        runner: Any = subprocess.run,
    ) -> None:
        configured = outbox_root if outbox_root is not None else os.environ.get(
            "HERMES_CRON_OUTBOX_DIR"
        )
        self.outbox_root = Path(configured) if configured else None
        self.keep_runs = max(1, keep_runs)
        self.timeout = timeout
        self._run = runner
        self._notification_sources: dict[str, Any] = {}

    @property
    def configured(self) -> bool:
        return self.outbox_root is not None

    def collect_all(self, targets: Iterable[RuntimeTargetLike], *, profiles: Any = None) -> int:
        """Collect every target. One failing runtime must not stop the others."""
        if not self.configured:
            return 0
        written = 0
        for target in targets:
            try:
                scopes = profiles(target) if profiles is not None else ["default"]
                for profile in scopes:
                    try:
                        written += self.collect(target, profile=profile)
                    except Exception as error:
                        print(f"cron_collect_failed runtime={target.runtime_id} profile={profile} type={type(error).__name__}", flush=True)
            except Exception as error:  # noqa: BLE001 - a stuck container is not fatal
                print(
                    f"cron_collect_failed runtime={target.runtime_id} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
        return written

    def collect(self, target: RuntimeTargetLike, *, profile: str = "default") -> int:
        scope = ProfileScope(profile)
        if not self.configured or not target.container_ref:
            return 0
        assert self.outbox_root is not None
        listing = self._list_runs(target, scope)
        destination_root = self.outbox_root.joinpath(target.runtime_id, *scope.outbox_parts)
        destination_root.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.NamedTemporaryFile(mode="w", dir=destination_root, prefix=".notifications-", delete=False) as stream:
            json.dump(self._notification_sources, stream)
            os.chmod(stream.name, 0o600)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(stream.name, destination_root / "run-notifications.json")
        written = 0
        for job_id, names in listing.items():
            if not JOB_ID_PATTERN.match(job_id):
                continue
            job_dir = self.outbox_root.joinpath(target.runtime_id, *scope.outbox_parts, job_id)
            for name in names:
                if not RUN_NAME_PATTERN.match(name):
                    continue
                destination = job_dir / name
                if destination.exists():
                    continue
                body = self._read_run(target, job_id, name, scope)
                if body is None:
                    continue
                job_dir.mkdir(parents=True, exist_ok=True)
                # 0600 under a 0700 tree: the Hub runs as the same user and
                # nothing else on the host should see model output.
                with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=job_dir, prefix=".run-", delete=False) as stream:
                    stream.write(body)
                    os.chmod(stream.name, 0o600)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(stream.name, destination)
                written += 1
            if job_dir.exists():
                self._prune(job_dir)
        if written and self.outbox_root.exists():
            self.outbox_root.chmod(0o700)
        return written

    def _docker(self, target: RuntimeTargetLike, script: str, scope: ProfileScope = ProfileScope()) -> str:
        command = [
            "docker", "exec", "-i",
            "--user", "10000:10000",
            "--env", f"HERMES_HOME={scope.home}",
            str(target.container_ref),
            "python", "-c", script,
        ]
        completed = self._run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=self.timeout,
        )
        if completed.returncode != 0:
            raise CronCollectionError(
                f"docker exec failed rc={completed.returncode}"
            )
        return completed.stdout

    def _list_runs(self, target: RuntimeTargetLike, scope: ProfileScope = ProfileScope()) -> dict[str, list[str]]:
        self._notification_sources = {}
        raw = self._docker(target, _LIST_SCRIPT.replace("/opt/data/cron/output", f"{scope.home}/cron/output"), scope).strip()
        if not raw:
            return {}
        try:
            payload = json.loads(raw.splitlines()[-1])
        except json.JSONDecodeError as error:
            raise CronCollectionError("cron listing was not JSON") from error
        if not isinstance(payload, dict):
            raise CronCollectionError("cron listing was not an object")
        metadata = payload.pop("__notification_sources__", {})
        if isinstance(metadata, dict):
            self._notification_sources = metadata
        result: dict[str, list[str]] = {}
        for job_id, names in payload.items():
            if isinstance(job_id, str) and isinstance(names, list):
                result[job_id] = [n for n in names if isinstance(n, str)]
        return result

    def _read_run(self, target: RuntimeTargetLike, job_id: str, name: str, scope: ProfileScope = ProfileScope()) -> str | None:
        # job_id and name are re-validated above; embedding them as JSON string
        # literals keeps the container-side script free of quoting hazards.
        script = PIN_DIRECTORY_SCRIPT + (
            "import json\n"
            f"directory = {json.dumps(scope.home + '/cron/output/' )} + {json.dumps(job_id)}\n"
            "directory_fd = pin_directory(directory)\n"
            f"fd = os.open({json.dumps(name)}, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)\n"
            "if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('Unsafe output file')\n"
            "with os.fdopen(fd, encoding='utf-8', errors='replace') as stream:\n"
            f"    print(json.dumps(stream.read({MAX_RUN_BYTES})))\n"
        )
        raw = self._docker(target, script, scope).strip()
        if not raw:
            return None
        try:
            body = json.loads(raw.splitlines()[-1])
        except json.JSONDecodeError:
            return None
        return body if isinstance(body, str) else None

    def _prune(self, job_dir: Path) -> None:
        runs = sorted(
            entry for entry in job_dir.iterdir()
            if entry.is_file() and RUN_NAME_PATTERN.match(entry.name)
        )
        for stale in runs[: max(0, len(runs) - self.keep_runs)]:
            stale.unlink(missing_ok=True)
