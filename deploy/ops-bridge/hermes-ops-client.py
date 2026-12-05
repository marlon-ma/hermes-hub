#!/usr/bin/env python3
"""Hermes ops client — the agent-side half of the ops bridge.

Installed at /opt/data/.hub/hermes-ops inside the personal runtime. The agent
invokes it from its terminal to drive host operations (repo read/edit/push,
deploy, service restarts, logs, docker, backup) through the audited bridge.

Usage:
    hermes-ops health
    hermes-ops repo-read <git-verb> [args...]        # e.g. log --oneline -20
    hermes-ops repo-sync
    hermes-ops repo-edit -m "message" [-f local:repo/path ...]
    hermes-ops release [--target staging|prod]
    hermes-ops job <job-id>
    hermes-ops service <status|restart|start|stop> <unit>
    hermes-ops logs <unit> [lines]
    hermes-ops docker ps
    hermes-ops docker logs <container> [lines]
    hermes-ops docker inspect <container>
    hermes-ops backup
    hermes-ops audit [limit]
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import socket
import sys


SOCKET = pathlib.Path(os.environ.get("HERMES_OPS_SOCKET", "/opt/data/.hub/hermes-ops.sock"))
TOKEN_FILE = pathlib.Path(os.environ.get("HERMES_OPS_TOKEN_FILE", "/opt/data/.hub/ops-token"))
MAX_FILE_BYTES = 512 * 1024


def token() -> str:
    try:
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    except OSError as error:
        raise SystemExit(f"ops client: cannot read token ({error})") from error


def call(verb: str, payload: dict) -> dict:
    body = json.dumps(payload, separators=(",", ":")).encode()
    request = (
        f"POST /{verb} HTTP/1.1\r\n"
        f"Host: ops\r\n"
        f"Authorization: Bearer {token()}\r\n"
        f"Content-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n\r\n"
    ).encode() + body
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(30)
            sock.connect(str(SOCKET))
            sock.sendall(request)
            chunks: list[bytes] = []
            while True:
                part = sock.recv(64 * 1024)
                if not part:
                    break
                chunks.append(part)
    except OSError as error:
        raise SystemExit(f"ops client: bridge unreachable ({error})") from error
    raw = b"".join(chunks)
    try:
        header, _, body_bytes = raw.partition(b"\r\n\r\n")
        status = int(header.split(b" ")[1])
        result = json.loads(body_bytes)
    except (ValueError, IndexError, json.JSONDecodeError) as error:
        raise SystemExit(f"ops client: bad response from bridge ({error})") from error
    return {"status": status, **result}


def main() -> int:
    parser = argparse.ArgumentParser(description="Hermes ops client")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("health")
    sub.add_parser("repo-sync")
    sub.add_parser("backup")
    sub.add_parser("audit").add_argument("limit", nargs="?", type=int, default=50)
    sub.add_parser("release").add_argument("--target", choices=["staging", "prod"], default="staging")
    repo_read = sub.add_parser("repo-read")
    # REMAINDER so git flags like --oneline and -20 are passed through instead
    # of being parsed as client options.
    repo_read.add_argument("argv", nargs=argparse.REMAINDER, help="git read verb + arguments (e.g. log --oneline -20)")
    repo_edit = sub.add_parser("repo-edit")
    repo_edit.add_argument("-m", "--message", required=True)
    repo_edit.add_argument("-f", "--file", action="append", required=True,
                           help="LOCAL_PATH:REPO_PATH (repeatable)")
    service = sub.add_parser("service")
    service.add_argument("action", choices=["status", "restart", "start", "stop"])
    service.add_argument("unit")
    logs = sub.add_parser("logs")
    logs.add_argument("unit")
    logs.add_argument("lines", nargs="?", type=int, default=200)
    docker = sub.add_parser("docker")
    docker_sub = docker.add_subparsers(dest="action", required=True)
    docker_sub.add_parser("ps")
    docker_logs = docker_sub.add_parser("logs")
    docker_logs.add_argument("container")
    docker_logs.add_argument("lines", nargs="?", type=int, default=200)
    docker_sub.add_parser("inspect").add_argument("container")
    job = sub.add_parser("job")
    job.add_argument("job_id")
    args = parser.parse_args()

    if args.command == "health":
        result = call("v1/health", {})
    elif args.command == "repo-read":
        result = call("v1/repo/read", {"argv": args.argv})
    elif args.command == "repo-sync":
        result = call("v1/repo/sync", {})
    elif args.command == "backup":
        result = call("v1/backup", {})
    elif args.command == "audit":
        result = call("v1/audit/recent", {"limit": args.limit})
    elif args.command == "release":
        result = call("v1/release", {"target": args.target})
    elif args.command == "service":
        result = call("v1/service", {"action": args.action, "unit": args.unit})
    elif args.command == "logs":
        result = call("v1/logs", {"unit": args.unit, "lines": args.lines})
    elif args.command == "docker":
        if args.action == "ps":
            result = call("v1/docker", {"action": "ps"})
        elif args.action == "logs":
            result = call("v1/docker", {"action": "logs", "args": [args.container], "lines": args.lines})
        else:
            result = call("v1/docker", {"action": "inspect", "args": [args.container]})
    elif args.command == "job":
        result = call("v1/job/" + args.job_id, {})
    elif args.command == "repo-edit":
        files = []
        for pair in args.file:
            if ":" not in pair:
                raise SystemExit("repo-edit: each -f must be LOCAL_PATH:REPO_PATH")
            local, repo_path = pair.split(":", 1)
            source = pathlib.Path(local)
            if not source.is_file():
                raise SystemExit(f"repo-edit: local file not found: {local}")
            if source.stat().st_size > MAX_FILE_BYTES:
                raise SystemExit(f"repo-edit: {local} exceeds {MAX_FILE_BYTES} bytes")
            files.append({"path": repo_path, "content": source.read_text(encoding="utf-8", errors="replace")})
        result = call("v1/repo/edit", {"files": files, "message": args.message})
    else:  # pragma: no cover
        raise SystemExit(f"unknown command: {args.command}")

    print(json.dumps(result, indent=2, ensure_ascii=False))
    if result.get("status", 200) >= 400:
        return 1
    if isinstance(result.get("exit_code"), int) and result["exit_code"] != 0:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
