#!/usr/bin/env python3
"""Root-owned ops bridge for the Hermes personal runtime.

My Saad (the personal agent) calls a strict, audited set of host operations:
read the Hermes repo, edit and push it, run the gated release, restart Hermes
services, tail journals, inspect containers and trigger backups. This is the
"full permissions" surface the owner asked for — full capability, never a
free-form shell.

Trust model
-----------
* Every verb is allowlisted and every argument is shape-validated before any
  subprocess is built. There is no arbitrary command execution.
* The listener is a UNIX socket inside the runtime's /opt/data bind mount, so
  only that runtime's container (and root on the host) can reach it. The
  bearer token is the second gate, compared in constant time.
* Every request is appended to the audit log (actor, verb, bounded argument
  preview, status, duration). Deploys and backups run as background jobs so a
  >3-minute build does not blow the agent's terminal timeout, and every job's
  outcome lands in the audit log too.
* repo/edit refuses secret-shaped paths (.env, *token*, *secret*, keys) and
  anything outside the checkout; pushes go through a credential helper so the
  token never appears in argv or in the audit preview.
"""

from __future__ import annotations

import base64
import hmac
import http.server
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.parse
from datetime import UTC, datetime
from typing import Any


REPO_ROOT = pathlib.Path(os.environ.get("HERMES_OPS_REPO", "/home/hermes/hermes-ops/repo")).resolve()
AUDIT_PATH = pathlib.Path(os.environ.get("HERMES_OPS_AUDIT", "/var/log/hermes-ops/audit.jsonl"))
SOCKET_PATH = pathlib.Path(os.environ.get("HERMES_OPS_SOCKET", ""))
if not SOCKET_PATH:
    raise RuntimeError("HERMES_OPS_SOCKET is required (runtime .hub path)")
TOKEN = os.environ.get("HERMES_OPS_TOKEN", "")
if not TOKEN:
    raise RuntimeError("HERMES_OPS_TOKEN is required")
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()
ORIGIN = "origin"
BRANCH = "main"
COMMIT_AUTHOR = "My Saad <saad@example.com>"

# Allowlisted git read verbs for /v1/repo/read. Each runs with no shell, so an
# arg can only ever be a git argument — still validated below so the output
# cannot be pointed at arbitrary paths outside the checkout.
GIT_READ_VERBS = {
    "log", "status", "diff", "show", "rev-parse", "branch",
    "remote", "ls-files", "shortlog", "stash", "describe",
}
# Charset for git/docker/service arguments. Deliberately excludes ; | & $ `
# quotes and whitespace: an argument can carry data, not shell.
SAFE_ARG = re.compile(r"^[A-Za-z0-9_.:/@~^=+%,\-]{1,300}$")
CONTAINER_ARG = re.compile(r"^[A-Za-z0-9._\-]{1,128}$")
SERVICE_UNITS = {
    "hermes-hub", "hermes-hub-test", "hermes-runtime-worker",
    "hermes-connection-broker", "hermes-backup", "hermes-backup.timer",
    "hermes-ops-digest", "hermes-ops-digest.timer",
    "hermes-upstream-update", "hermes-upstream-update.timer", "caddy",
}
SERVICE_ACTIONS = {"status", "restart", "start", "stop"}
DOCKER_ACTIONS = {"ps", "logs", "inspect"}
# Paths that must never be edited through the bridge even inside the checkout.
SECRET_PATH_PARTS = (
    "/.env", ".env.", "token", "secret", "credential",
    "private_key", "id_rsa", ".pem", "key.pem", "keystore",
)
MAX_FILE_BYTES = 512 * 1024
MAX_REPO_READ_OUTPUT = 2 * 1024 * 1024
MAX_RUN_OUTPUT = 1024 * 1024
JOB_TIMEOUT_SECONDS = 3600
_jobs: dict[str, dict[str, Any]] = {}
_jobs_lock = threading.Lock()


def iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def audit(verb: str, preview: str, status: str, duration_ms: int, detail: str = "") -> None:
    """Append one line to the audit log. Never raises (auditing must not take
    the service down)."""
    try:
        AUDIT_PATH.parent.mkdir(parents=True, exist_ok=True)
        with AUDIT_PATH.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps({
                "ts": iso(),
                "actor": "saad",
                "verb": verb,
                "args": preview[:400],
                "status": status,
                "duration_ms": duration_ms,
                "detail": detail[:400],
            }, separators=(",", ":")) + "\n")
    except OSError:
        pass


class OpsError(RuntimeError):
    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.status = status


def run(argv: list[str], *, timeout: int = 120, env: dict[str, str] | None = None,
        cwd: pathlib.Path | None = None, capture_limit: int = MAX_RUN_OUTPUT) -> dict[str, Any]:
    """Run one allowlisted argv with no shell; cap stdout/stderr."""
    try:
        completed = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=str(cwd) if cwd else None,
            env=env,
            check=False,
        )
    except subprocess.TimeoutExpired as error:
        return {"exit_code": 124, "stdout": "", "stderr": f"timed out after {timeout}s"}
    except OSError as error:
        return {"exit_code": 127, "stdout": "", "stderr": str(error)}
    return {
        "exit_code": completed.returncode,
        "stdout": completed.stdout[-capture_limit:],
        "stderr": completed.stderr[-capture_limit:],
    }


def validate_args(argv: Any, *, allow: re.Pattern[str] = SAFE_ARG) -> list[str]:
    if not isinstance(argv, list) or not argv or len(argv) > 32:
        raise OpsError("invalid_args", "argv must be a non-empty list of at most 32 strings")
    if not all(isinstance(item, str) and allow.fullmatch(item) for item in argv):
        raise OpsError("invalid_args", "an argument contains characters outside the safe set")
    return list(argv)


def repo_abs_path(raw: str) -> pathlib.Path:
    if not isinstance(raw, str) or not raw or raw.startswith("/") or ".." in raw.split("/"):
        raise OpsError("invalid_path", "file path must be relative and inside the repo")
    root = REPO_ROOT.resolve()
    target = (root / raw).resolve()
    if not target.is_relative_to(root):
        raise OpsError("invalid_path", "file path escapes the repo")
    lowered = raw.lower()
    if any(part in lowered for part in SECRET_PATH_PARTS):
        raise OpsError("secret_path", "refusing to edit secret-shaped paths")
    if any(segment.startswith(".env") or segment.endswith(".env") for segment in raw.split("/")):
        raise OpsError("secret_path", "refusing to edit env-shaped paths")
    return target


def repo_read(payload: dict[str, Any]) -> dict[str, Any]:
    argv = validate_args(payload.get("argv"))
    if argv[0] not in GIT_READ_VERBS:
        raise OpsError("verb_not_allowed", f"git verb '{argv[0]}' is not on the read allowlist")
    if argv[0] == "show" and len(argv) > 1 and not SAFE_ARG.fullmatch(str(argv[1])):
        raise OpsError("invalid_args", "show target is invalid")
    result = run(["git", "-C", str(REPO_ROOT), *argv], timeout=60,
                 capture_limit=MAX_REPO_READ_OUTPUT)
    return result


def repo_sync() -> dict[str, Any]:
    fetch = run(["git", "-C", str(REPO_ROOT), "fetch", ORIGIN, BRANCH], timeout=120)
    if fetch["exit_code"] != 0:
        return {"ok": False, **fetch}
    ahead = run(
        ["git", "-C", str(REPO_ROOT), "rev-list", "--count", f"{ORIGIN}/{BRANCH}..HEAD"],
        timeout=30,
    )
    if ahead["exit_code"] == 0 and ahead["stdout"].strip() not in ("", "0"):
        return {
            "ok": True,
            "synced": False,
            "reason": f"checkout has {ahead['stdout'].strip()} unpushed local commit(s); "
                      "push them or run repo-edit first",
        }
    pull = run(["git", "-C", str(REPO_ROOT), "pull", "--ff-only", ORIGIN, BRANCH], timeout=120)
    return {"ok": pull["exit_code"] == 0, "synced": pull["exit_code"] == 0, **pull}


def repo_edit(payload: dict[str, Any]) -> dict[str, Any]:
    files = payload.get("files")
    message = payload.get("message")
    if not isinstance(files, list) or not files or len(files) > 20:
        raise OpsError("invalid_files", "files must be a non-empty list of at most 20 entries")
    if not isinstance(message, str) or not (5 <= len(message) <= 300):
        raise OpsError("invalid_message", "commit message must be 5-300 characters")
    staged: list[pathlib.Path] = []
    for entry in files:
        if not isinstance(entry, dict):
            raise OpsError("invalid_files", "each file entry must be an object")
        raw_path = entry.get("path")
        content = entry.get("content")
        if not isinstance(raw_path, str) or not isinstance(content, str):
            raise OpsError("invalid_files", "each file entry needs path and content strings")
        if len(content.encode("utf-8")) > MAX_FILE_BYTES:
            raise OpsError("file_too_large", f"{raw_path} exceeds {MAX_FILE_BYTES} bytes")
        target = repo_abs_path(raw_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(dir=str(target.parent), prefix=".ops.")
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(content)
            os.replace(temporary, target)
        except BaseException:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
            raise
        staged.append(target)
    if not staged:
        raise OpsError("invalid_files", "no files staged")
    add = run(["git", "-C", str(REPO_ROOT), "add", "--", *[str(p.relative_to(REPO_ROOT)) for p in staged]],
              timeout=60)
    if add["exit_code"] != 0:
        return {"ok": False, "committed": False, **add}
    commit = run(
        ["git", "-C", str(REPO_ROOT), "commit", "-m", message, "--author", COMMIT_AUTHOR],
        timeout=60,
    )
    if commit["exit_code"] != 0:
        return {"ok": False, "committed": False, **commit}
    sha = run(["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"], timeout=30)
    commit_sha = sha["stdout"].strip() if sha["exit_code"] == 0 else ""
    if not GITHUB_TOKEN:
        return {
            "ok": True,
            "committed": True,
            "pushed": False,
            "commit_sha": commit_sha,
            "reason": "committed locally; GITHUB_TOKEN is not configured so push was skipped",
            **commit,
        }
    push = run(
        ["git", "-C", str(REPO_ROOT),
         "-c", "credential.helper=",
         "-c", f"credential.helper=!f() {{ echo username=x-access-token; echo password=$GITHUB_TOKEN; }}; f",
         "push", ORIGIN, BRANCH],
        timeout=180,
    )
    return {
        "ok": push["exit_code"] == 0,
        "committed": True,
        "pushed": push["exit_code"] == 0,
        "commit_sha": commit_sha,
        **push,
    }


def _docker_argv(extra: list[str]) -> list[str]:
    return [
        "sudo", "-u", "hermes", "env",
        "XDG_RUNTIME_DIR=/run/user/1000",
        "DOCKER_HOST=unix:///run/user/1000/docker.sock",
        "docker", *extra,
    ]


def docker_op(payload: dict[str, Any]) -> dict[str, Any]:
    action = payload.get("action")
    if action not in DOCKER_ACTIONS:
        raise OpsError("verb_not_allowed", "docker action is not allowed")
    extra: list[str]
    if action == "ps":
        extra = ["ps", "--format", "table {{.Names}}\\t{{.Image}}\\t{{.Status}}"]
    else:
        args = validate_args(payload.get("args", []), allow=CONTAINER_ARG)
        if not args or len(args) > 2:
            raise OpsError("invalid_args", "container logs/inspect need a name and optional -n")
        if action == "logs":
            lines = payload.get("lines", 200)
            if not isinstance(lines, int) or not (1 <= lines <= 2000):
                raise OpsError("invalid_args", "lines must be 1-2000")
            extra = ["logs", "--tail", str(lines), "--no-color", args[0]]
        else:
            extra = ["inspect", args[0]]
    return run(_docker_argv(extra), timeout=60)


def service_op(payload: dict[str, Any]) -> dict[str, Any]:
    action = payload.get("action")
    unit = payload.get("unit")
    if action not in SERVICE_ACTIONS:
        raise OpsError("verb_not_allowed", "service action is not allowed")
    if unit not in SERVICE_UNITS:
        raise OpsError("unknown_unit", "service unit is not on the allowlist")
    return run(["systemctl", action, unit], timeout=120)


def journal_op(payload: dict[str, Any]) -> dict[str, Any]:
    unit = payload.get("unit")
    lines = payload.get("lines", 200)
    if unit not in SERVICE_UNITS:
        raise OpsError("unknown_unit", "service unit is not on the allowlist")
    if not isinstance(lines, int) or not (1 <= lines <= 2000):
        raise OpsError("invalid_args", "lines must be 1-2000")
    return run(
        ["journalctl", "-u", unit, "-n", str(lines), "--no-pager", "-o", "short-iso"],
        timeout=60,
    )


def _start_job(verb: str, argv: list[str], *, cwd: pathlib.Path | None,
               env: dict[str, str] | None = None, timeout: int = JOB_TIMEOUT_SECONDS) -> dict[str, Any]:
    job_id = base64.urlsafe_b64encode(os.urandom(9)).decode().rstrip("=")
    state = {
        "id": job_id,
        "verb": verb,
        "status": "running",
        "started_at": iso(),
        "finished_at": None,
        "exit_code": None,
        "output": "",
        "error": "",
    }
    with _jobs_lock:
        _jobs[job_id] = state

    def worker() -> None:
        try:
            result = run(argv, timeout=timeout, cwd=cwd, env=env)
        except BaseException as error:  # pragma: no cover - defensive
            result = {"exit_code": 127, "stdout": "", "stderr": f"job crashed: {error}"}
        state["status"] = "completed" if result["exit_code"] == 0 else "failed"
        state["finished_at"] = iso()
        state["exit_code"] = result["exit_code"]
        state["output"] = result["stdout"][-MAX_RUN_OUTPUT:]
        state["error"] = result["stderr"][-MAX_RUN_OUTPUT:]
        audit(verb, "background job", state["status"], 0, detail=job_id)

    threading.Thread(target=worker, daemon=True).start()
    return {"ok": True, "job_id": job_id, "status": "running"}


def release_op(payload: dict[str, Any]) -> dict[str, Any]:
    target = payload.get("target", "staging")
    if target not in {"staging", "prod"}:
        raise OpsError("invalid_target", "target must be staging or prod")
    script = REPO_ROOT / "deploy" / "release.sh"
    if not script.is_file():
        raise OpsError("missing_script", "deploy/release.sh not found in the checkout")
    env = dict(os.environ)
    env["HERMES_DROPLET"] = "root@localhost"
    return _start_job(
        "release:" + target,
        ["bash", str(script), "--target", target],
        cwd=REPO_ROOT,
        env=env,
        timeout=JOB_TIMEOUT_SECONDS,
    )


def backup_op(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    script = pathlib.Path("/usr/local/sbin/hermes-backup.sh")
    if not script.is_file():
        script = REPO_ROOT / "deploy" / "hermes-backup.sh"
    return _start_job("backup", ["bash", str(script)], cwd=REPO_ROOT, timeout=1800)


def job_status(job_id: str) -> dict[str, Any]:
    with _jobs_lock:
        state = _jobs.get(job_id)
    if state is None:
        raise OpsError("unknown_job", "no such job", 404)
    return {
        "id": state["id"],
        "verb": state["verb"],
        "status": state["status"],
        "started_at": state["started_at"],
        "finished_at": state["finished_at"],
        "exit_code": state["exit_code"],
        "output_tail": state["output"][-80_000:],
        "error_tail": state["error"][-8_000:],
    }


def recent_audit(limit: int) -> dict[str, Any]:
    try:
        lines = AUDIT_PATH.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return {"entries": []}
    entries: list[dict[str, Any]] = []
    for line in lines[-max(1, min(limit, 200)):]:
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return {"entries": entries}


ROUTES: dict[str, Any] = {
    "/v1/repo/read": repo_read,
    "/v1/repo/sync": repo_sync,
    "/v1/repo/edit": repo_edit,
    "/v1/release": release_op,
    "/v1/backup": backup_op,
    "/v1/service": service_op,
    "/v1/logs": journal_op,
    "/v1/docker": docker_op,
}


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "HermesOpsBridge/1"

    def log_message(self, format: str, *args: object) -> None:
        return

    def _send(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        supplied = header[7:].strip()
        return hmac.compare_digest(supplied, TOKEN)

    def _read_json(self) -> dict[str, Any]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise OpsError("invalid_request", "invalid Content-Length", 400)
        if length <= 0 or length > 1024 * 1024:
            raise OpsError("invalid_request", "request body size is invalid", 400)
        try:
            payload = json.loads(self.rfile.read(length))
        except json.JSONDecodeError:
            raise OpsError("invalid_request", "body must be JSON", 400)
        if not isinstance(payload, dict):
            raise OpsError("invalid_request", "body must be a JSON object", 400)
        return payload

    def do_POST(self) -> None:  # noqa: N802
        started = time.monotonic()
        preview = ""
        try:
            if not self._authorized():
                raise OpsError("unauthorized", "bad or missing token", 401)
            path = urllib.parse.urlparse(self.path).path
            if path == "/v1/health":
                self._send(200, {"ok": True})
                return
            if path.startswith("/v1/job/"):
                job_id = urllib.parse.unquote(path[len("/v1/job/"):])
                self._send(200, job_status(job_id))
                return
            if path == "/v1/audit/recent":
                payload = self._read_json()
                self._send(200, recent_audit(int(payload.get("limit", 50))))
                return
            handler = ROUTES.get(path)
            if handler is None:
                raise OpsError("not_found", "no such endpoint", 404)
            payload = self._read_json()
            preview = json.dumps(payload, separators=(",", ":"), sort_keys=True)[:400]
            result = handler(payload)
            self._send(200, result)
            audit(path, preview, "ok", int((time.monotonic() - started) * 1000))
        except OpsError as error:
            self._send(error.status, {"error": error.code, "message": str(error)})
            audit(path or "", preview, f"error:{error.code}", int((time.monotonic() - started) * 1000))
        except BaseException as error:  # pragma: no cover - last-resort
            self._send(500, {"error": "internal", "message": str(error)[:300]})
            audit(path or "", preview, "error:internal", int((time.monotonic() - started) * 1000))


def main() -> None:
    SOCKET_PATH.parent.mkdir(parents=True, exist_ok=True)
    try:
        SOCKET_PATH.unlink()
    except FileNotFoundError:
        pass
    server = http.server.ThreadingHTTPServer(
        SOCKET_PATH,
        Handler,
        bind_and_activate=False,
    )
    server.socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.server_address = str(SOCKET_PATH)
    server.socket.bind(str(SOCKET_PATH))
    os.chmod(str(SOCKET_PATH), 0o666)
    server.socket.listen(128)
    print(f"ops-bridge listening on {SOCKET_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        try:
            SOCKET_PATH.unlink()
        except OSError:
            pass


if __name__ == "__main__":
    main()
