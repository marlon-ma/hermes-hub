#!/usr/bin/env python3
"""Prepare or activate the exact-chat Caddy encoding exclusion with guarded rollback.

prepare only writes a new private control directory. apply requires fresh idle
counts on stdin and checks the original file and loaded config before mutation.
"""
import argparse
import difflib
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

POLICY = Path(__file__).with_name("hermes-streaming-encode.caddy")
LOG_POLICY = Path(__file__).with_name("hermes-liveview-log-fields.caddy")
ADMIN_URL = "http://127.0.0.1:2019/config/"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def run(command):
    return subprocess.run(command, check=True, capture_output=True, text=True).stdout.strip()


def adapted(path):
    return json.loads(run(["caddy", "adapt", "--config", str(path), "--adapter", "caddyfile"]))


def loaded():
    with urllib.request.urlopen(ADMIN_URL, timeout=5) as response:
        return json.load(response)


def candidate_bytes(before, policy, change="streaming-encode"):
    text = before.decode()
    lines = text.splitlines(keepends=True)
    if change == "liveview-log-redaction":
        starts = [i for i, line in enumerate(lines) if line.strip() == "request>uri query {"]
        if len(starts) != 1 or "resp_headers>Location" in text:
            raise RuntimeError("expected one original URI query filter and no Location filter")
        start = starts[0]
        end = next(i for i in range(start + 1, len(lines)) if lines[i].strip() == "}")
        if [line.strip() for line in lines[start:end + 1]] != ["request>uri query {", "delete hubToken", "}"]:
            raise RuntimeError("existing URI filter differs from reviewed baseline")
        indent = lines[start][:len(lines[start]) - len(lines[start].lstrip())]
        lines[start:end + 1] = [indent + line + "\n" for line in policy.strip().splitlines()]
        return "".join(lines).encode()
    matches = [i for i, line in enumerate(lines) if line.strip() == "encode zstd gzip"]
    if len(matches) != 1 or "@hermes_compressible" in text:
        raise RuntimeError("expected one unconditional encode directive and no existing policy")
    index = matches[0]
    indent = lines[index][:len(lines[index]) - len(lines[index].lstrip())]
    lines[index] = "".join(indent + line + "\n" for line in policy.strip().splitlines())
    return "".join(lines).encode()


def exclusive(path, data):
    with path.open("xb") as stream:
        os.chmod(path, 0o600)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def atomic_replace(path, data, metadata):
    fd, name = tempfile.mkstemp(prefix=".hermes-caddy-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            os.fchmod(stream.fileno(), metadata["mode"])
            os.fchown(stream.fileno(), metadata["uid"], metadata["gid"])
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def fresh_idle_gate(gate):
    age = time.time() - gate["checked_at"]
    counts = gate["counts"]
    if not -2 <= age <= 20 or set(counts) != {"runtime_jobs", "runtime_chat_commands"}:
        raise RuntimeError("fresh activity gate is missing or expired")
    if any(type(value) is not int or value != 0 for value in counts.values()):
        raise RuntimeError("runtime activity is not idle")


def validate(path):
    run(["caddy", "validate", "--config", str(path), "--adapter", "caddyfile"])


def prepare(args):
    config = args.config.absolute()
    if config.is_symlink() or not config.is_file():
        raise RuntimeError("config must be a regular file, not a symlink")
    before = config.read_bytes()
    policy = LOG_POLICY if args.change == "liveview-log-redaction" else POLICY
    after = candidate_bytes(before, policy.read_text(), args.change)
    old_adapted = adapted(config)
    if canonical(loaded()) != canonical(old_adapted):
        raise RuntimeError("loaded config differs from the on-disk config")
    args.control.mkdir(mode=0o700, parents=False, exist_ok=False)
    exclusive(args.control / "Caddyfile.before", before)
    exclusive(args.control / "Caddyfile.candidate", after)
    exclusive(args.control / "apply-streaming-encode.py", Path(__file__).read_bytes())
    exclusive(args.control / policy.name, policy.read_bytes())
    validate(args.control / "Caddyfile.candidate")
    new_adapted = adapted(args.control / "Caddyfile.candidate")
    if args.change == "liveview-log-redaction" and old_adapted.get("apps") != new_adapted.get("apps"):
        raise RuntimeError("log redaction unexpectedly changed application routes or encoding")
    metadata = config.stat()
    manifest = {
        "config": str(config), "before_sha256": sha(before), "candidate_sha256": sha(after),
        "before_loaded_sha256": sha(canonical(old_adapted)),
        "candidate_loaded_sha256": sha(canonical(new_adapted)),
        "metadata": {"mode": stat.S_IMODE(metadata.st_mode), "uid": metadata.st_uid, "gid": metadata.st_gid},
        "caddy_version": run(["caddy", "version"]), "caddy_pid": run(["systemctl", "show", "caddy", "--property=MainPID", "--value"]),
        "hub_pid": run(["systemctl", "show", "hermes-hub-test", "--property=MainPID", "--value"]),
        "probe_url": args.probe_url, "prepared_at": time.time(),
        "change": args.change,
        "policy_sha256": sha(policy.read_bytes()), "script_sha256": sha(Path(__file__).read_bytes()),
    }
    exclusive(args.control / "manifest.json", json.dumps(manifest, indent=2).encode() + b"\n")
    diff = "".join(difflib.unified_diff(before.decode().splitlines(True), after.decode().splitlines(True), fromfile="Caddyfile.before", tofile="Caddyfile.candidate"))
    exclusive(args.control / "candidate.diff", diff.encode())
    print(json.dumps({"status": "prepared", "control": str(args.control), "manifest": manifest}, indent=2))


def activate(args):
    import sys
    manifest = json.loads((args.control / "manifest.json").read_text())
    fresh_idle_gate(json.load(sys.stdin))
    config = Path(manifest["config"])
    before = (args.control / "Caddyfile.before").read_bytes()
    after = (args.control / "Caddyfile.candidate").read_bytes()
    if sha(before) != manifest["before_sha256"] or sha(after) != manifest["candidate_sha256"]:
        raise RuntimeError("control file checksum mismatch")
    if sha(Path(__file__).read_bytes()) != manifest["script_sha256"]:
        raise RuntimeError("activation script changed after preparation")
    if config.is_symlink() or sha(config.read_bytes()) != manifest["before_sha256"]:
        raise RuntimeError("live config changed after preparation")
    metadata = config.stat()
    if {"mode": stat.S_IMODE(metadata.st_mode), "uid": metadata.st_uid, "gid": metadata.st_gid} != manifest["metadata"]:
        raise RuntimeError("live config ownership or permissions changed after preparation")
    if sha(canonical(loaded())) != manifest["before_loaded_sha256"]:
        raise RuntimeError("loaded config changed after preparation")
    if run(["caddy", "version"]) != manifest["caddy_version"]:
        raise RuntimeError("Caddy binary version changed after preparation")
    validate(args.control / "Caddyfile.candidate")
    # A separately reviewed Hub release may have activated after preparation.
    # The reload must preserve the processes that are running immediately now.
    caddy_before = run(["systemctl", "show", "caddy", "--property=MainPID", "--value"])
    hub_before = run(["systemctl", "show", "hermes-hub-test", "--property=MainPID", "--value"])
    exclusive(args.control / "activation-started.json", canonical({"started_at": time.time()}))
    changed = False
    stage = "replace_config"
    receipt = {"status": "failed", "control": str(args.control)}
    def interrupted(signum, frame):
        raise RuntimeError(f"activation interrupted by signal {signum}")
    previous_handlers = {sig: signal.signal(sig, interrupted) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        # Mark before replacement so an interruption during the atomic swap
        # cannot skip restoration. Restoring unchanged bytes is safe.
        changed = True
        atomic_replace(config, after, manifest["metadata"])
        stage = "graceful_reload"
        run(["caddy", "reload", "--config", str(config), "--adapter", "caddyfile"])
        stage = "verify_loaded_config"
        if sha(canonical(loaded())) != manifest["candidate_loaded_sha256"]:
            raise RuntimeError("loaded config does not match candidate")
        if run(["systemctl", "is-active", "caddy"]) != "active":
            raise RuntimeError("Caddy is not active")
        caddy_pid = run(["systemctl", "show", "caddy", "--property=MainPID", "--value"])
        hub_pid = run(["systemctl", "show", "hermes-hub-test", "--property=MainPID", "--value"])
        if caddy_pid != caddy_before or hub_pid != hub_before:
            raise RuntimeError("graceful reload unexpectedly changed service process identity")
        stage = "public_probe"
        with urllib.request.urlopen(manifest["probe_url"], timeout=15) as response:
            if response.status != 200:
                raise RuntimeError("public login probe failed")
        receipt.update(status="activated", caddy_pid=caddy_pid, hub_pid=hub_pid,
            candidate_sha256=manifest["candidate_sha256"], loaded_sha256=manifest["candidate_loaded_sha256"],
            public_probe_status=200, activated_at=time.time(), rollback=False)
    except BaseException as error:
        receipt.update(stage=stage, error_type=type(error).__name__, error=str(error))
        if changed:
            for sig in previous_handlers:
                signal.signal(sig, signal.SIG_IGN)
            try:
                atomic_replace(config, before, manifest["metadata"])
                run(["caddy", "reload", "--config", str(config), "--adapter", "caddyfile"])
                receipt["rollback"] = sha(canonical(loaded())) == manifest["before_loaded_sha256"]
            except BaseException as rollback_error:
                receipt["rollback"] = False
                receipt["rollback_error"] = str(rollback_error)
        raise
    finally:
        for sig, handler in previous_handlers.items():
            signal.signal(sig, handler)
        exclusive(args.control / "activation-result.json", json.dumps(receipt, indent=2).encode() + b"\n")
        print(json.dumps(receipt, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("prepare", "apply"))
    parser.add_argument("--control", type=Path, required=True)
    parser.add_argument("--config", type=Path, default=Path("/etc/caddy/Caddyfile"))
    parser.add_argument("--probe-url", default="https://hermes-test.example.com/login")
    parser.add_argument("--change", choices=("streaming-encode", "liveview-log-redaction"), default="streaming-encode")
    args = parser.parse_args()
    (prepare if args.mode == "prepare" else activate)(args)


if __name__ == "__main__":
    main()
