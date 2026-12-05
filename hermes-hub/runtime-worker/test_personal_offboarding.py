"""PersonalOffboarder retires a personal workspace from the host side.

The admin RPC has already locked sign-in; these cover the worker half — step
ordering, resume-after-failure semantics (destructive steps must not repeat),
missing-container tolerance, the archive pipeline shape, the targets-file
rewrite, and the failure bookkeeping the retry UI depends on.
"""
from __future__ import annotations

import json
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

import personal_offboarding
from personal_offboarding import PersonalOffboarder

ORG = "00000000-0000-4000-8000-000000000001"
RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
OFFBOARDING_ID = "22222222-2222-4222-8222-222222222222"
USER_ID = "33333333-3333-4333-8333-333333333333"
CONTAINER = "hermes-personal-u-deadbeefdeadbeef-personal-1"
SIDECAR = "hermes-personal-u-deadbeefdeadbeef-personal-tool-gateway-1"
PROJECT = "hermes-personal-u-deadbeefdeadbeef"


class FakeTarget:
    container_ref = CONTAINER
    workspace_mode = "personal"


class FakeRuntime:
    def __init__(self, with_target=True) -> None:
        self.targets = {RUNTIME_ID: FakeTarget()} if with_target else {}


class FakeBridge:
    user_id = "99999999-9999-4999-8999-999999999999"

    def __init__(self) -> None:
        self.patches: list[tuple[str, list, dict]] = []
        self.rpcs: list[tuple[str, dict]] = []

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        if table.startswith("rpc/"):
            self.rpcs.append((table, payload or {}))
            return None
        if method == "PATCH":
            self.patches.append((table, query or [], payload or {}))
            return [payload]
        if table == "runtime_instances":
            return [{"container_ref": CONTAINER}]
        raise AssertionError(f"unexpected GET {table}")


def row(steps=None, runtime_id=RUNTIME_ID):
    return {
        "id": OFFBOARDING_ID, "organization_id": ORG, "user_id": USER_ID,
        "runtime_id": runtime_id, "status": "running", "steps": steps or {},
    }


class FakeDocker:
    """Answers docker + bash pipeline calls; scriptable per-command failure."""

    def __init__(self, tmp: pathlib.Path, accounts=("work",), fail_on=None) -> None:
        self.tmp = tmp
        self.accounts = accounts
        self.fail_on = fail_on or (lambda cmd: False)
        self.calls: list[list[str]] = []

    def __call__(self, cmd, check, capture_output, text, input=None, timeout=None):
        self.calls.append(cmd)
        if self.fail_on(cmd):
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="boom")
        if cmd[0] == "bash":
            # The archive pipeline: emulate by creating the -out file.
            script = cmd[2]
            out = script.split("-out ", 1)[1].strip()
            pathlib.Path(out).write_bytes(b"encrypted-bytes")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        if "status" in cmd and "python" in cmd:
            payload = {"connected": True, "accounts": {name: {} for name in self.accounts}}
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(payload), stderr="")
        if "inspect" in cmd and any("compose.project" in part for part in cmd):
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{PROJECT}\n", stderr="")
        if "ps" in cmd and any("compose.project" in part for part in cmd):
            return subprocess.CompletedProcess(cmd, 0, stdout=f"{CONTAINER}\n{SIDECAR}\n", stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout=CONTAINER, stderr="")


class OffboardingTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = pathlib.Path(self._tmp.name)
        self.targets_path = self.tmp / "runtime-targets.json"
        self.targets_path.write_text(
            json.dumps({RUNTIME_ID: {"base_url": "http://127.0.0.1:9200"}}), encoding="utf-8"
        )
        self.env = {
            "HERMES_RUNTIME_TARGETS_FILE": str(self.targets_path),
            "HERMES_OFFBOARD_ARCHIVE_DIR": str(self.tmp / "archives"),
            "HERMES_OFFBOARD_KEY_DIR": str(self.tmp / "keys"),
        }

    def offboarder(self) -> PersonalOffboarder:
        with mock.patch.dict(personal_offboarding.os.environ, self.env):
            return PersonalOffboarder()

    def run_process(self, docker: FakeDocker, the_row, runtime=None):
        bridge = FakeBridge()
        worker = self.offboarder()
        with mock.patch.object(personal_offboarding.subprocess, "run", docker):
            changed = worker.process(bridge, runtime or FakeRuntime(), the_row)
        return bridge, changed

    def test_happy_path_runs_all_steps_in_order_and_completes(self) -> None:
        docker = FakeDocker(self.tmp)
        bridge, changed = self.run_process(docker, row())

        recorded = [
            (payload.get("current_step"), (payload.get("steps") or {}).get(payload.get("current_step")))
            for _, _, payload in bridge.patches
            if payload.get("current_step")
        ]
        self.assertEqual([step for step, _ in recorded],
                         ["archive", "remove_container", "remove_target"])
        self.assertEqual(recorded[0][1], "done")
        self.assertEqual(recorded[1][1], "done")

        archive = self.tmp / "archives" / f"{OFFBOARDING_ID}.tar.gz.enc"
        key = self.tmp / "keys" / f"{OFFBOARDING_ID}.key"
        self.assertTrue(archive.exists())
        self.assertTrue(key.exists())
        self.assertEqual(key.stat().st_mode & 0o777, 0o600)

        removals = [cmd[-1] for cmd in docker.calls if cmd[0] != "bash" and cmd[1:2] == ["rm"]]
        self.assertEqual(removals, [CONTAINER, SIDECAR])  # whole compose project, sidecars included
        self.assertNotIn(RUNTIME_ID, json.loads(self.targets_path.read_text(encoding="utf-8")))
        self.assertTrue(changed)
        self.assertEqual(bridge.rpcs, [("rpc/complete_personal_offboarding",
                                        {"target_offboarding_id": OFFBOARDING_ID})])
        expires_patches = [p for _, _, p in bridge.patches if "archive_expires_at" in p]
        self.assertEqual(len(expires_patches), 1)

    def test_resume_skips_done_destructive_steps(self) -> None:
        docker = FakeDocker(self.tmp)
        steps = {"archive": "done", "remove_container": "done"}
        bridge, changed = self.run_process(docker, row(steps=steps))
        # No new archive was written, no docker rm issued.
        self.assertFalse((self.tmp / "archives" / f"{OFFBOARDING_ID}.tar.gz.enc").exists())
        self.assertNotIn("rm", [cmd[1] for cmd in docker.calls if len(cmd) > 1 and cmd[0] != "bash"])
        self.assertTrue(changed)
        self.assertEqual(len(bridge.rpcs), 1)

    def test_no_container_still_retires_cleanly(self) -> None:
        docker = FakeDocker(self.tmp, fail_on=lambda cmd: cmd[:2] == ["docker", "inspect"])
        bridge, _ = self.run_process(docker, row())
        states = {payload.get("current_step"): (payload.get("steps") or {}).get(payload.get("current_step"))
                  for _, _, payload in bridge.patches if payload.get("current_step")}
        self.assertEqual(states["archive"], "skipped_no_container")
        self.assertEqual(len(bridge.rpcs), 1)

    def test_never_provisioned_user_finalizes_without_docker(self) -> None:
        docker = FakeDocker(self.tmp)
        bridge, changed = self.run_process(docker, row(runtime_id=None), runtime=FakeRuntime(False))
        self.assertEqual(docker.calls, [])
        self.assertFalse(changed)
        self.assertEqual(len(bridge.rpcs), 1)

    def test_archive_failure_marks_failed_and_keeps_container(self) -> None:
        docker = FakeDocker(self.tmp, fail_on=lambda cmd: cmd[0] == "bash")
        bridge, _ = self.run_process(docker, row())
        final = [p for _, _, p in bridge.patches if p.get("status") == "failed"]
        self.assertEqual(len(final), 1)
        self.assertEqual(final[0]["error_code"], "archive_failed")
        self.assertEqual(final[0]["current_step"], "archive")
        self.assertEqual(bridge.rpcs, [])
        self.assertNotIn("rm", [cmd[1] for cmd in docker.calls if len(cmd) > 1 and cmd[0] != "bash"])
        # Targets untouched: the runtime is still live.
        self.assertIn(RUNTIME_ID, json.loads(self.targets_path.read_text(encoding="utf-8")))

    def test_archive_pipeline_uses_pbkdf2_encryption_and_key_file(self) -> None:
        docker = FakeDocker(self.tmp)
        self.run_process(docker, row())
        script = next(cmd[2] for cmd in docker.calls if cmd[0] == "bash")
        self.assertIn("set -o pipefail", script)
        self.assertIn(f"cp {CONTAINER}:/opt/data -", script)
        self.assertIn("openssl enc -aes-256-cbc -pbkdf2 -pass file:", script)

    def test_secrets_env_file_is_retired_with_the_project(self) -> None:
        secrets_dir = self.tmp / "secrets"
        secrets_dir.mkdir()
        env_file = secrets_dir / "u-deadbeefdeadbeef-personal.env"
        env_file.write_text("API_SERVER_KEY=abc\n", encoding="utf-8")
        self.env["HERMES_RUNTIME_SECRETS_DIR"] = str(secrets_dir)
        self.run_process(FakeDocker(self.tmp), row())
        self.assertFalse(env_file.exists())

    def test_claim_swallows_http_failures(self) -> None:
        class FailingBridge:
            user_id = "u"

            def rest(self, *a, **k):
                raise RuntimeError("supabase down")

        self.assertIsNone(self.offboarder().claim(FailingBridge()))


class SweepBridge:
    """Records sweep queries/patches; returns scripted due rows."""

    def __init__(self, rows: list[dict] | None = None) -> None:
        self.rows = rows or []
        self.gets: list[tuple[str, list]] = []
        self.patches: list[tuple[str, list, dict]] = []
        self.fail_get = False

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        if self.fail_get and method == "GET":
            raise RuntimeError("supabase down")
        if method == "PATCH":
            self.patches.append((table, query or [], payload or {}))
            return [payload]
        self.gets.append((table, query or []))
        return self.rows


class ArchiveRetentionTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = pathlib.Path(self._tmp.name)
        self.archive_dir = self.tmp / "archives"
        self.key_dir = self.tmp / "keys"
        self.archive_dir.mkdir(mode=0o700)
        self.key_dir.mkdir(mode=0o700)
        self.env = {
            "HERMES_OFFBOARD_ARCHIVE_DIR": str(self.archive_dir),
            "HERMES_OFFBOARD_KEY_DIR": str(self.key_dir),
        }

    def offboarder(self) -> PersonalOffboarder:
        with mock.patch.dict(personal_offboarding.os.environ, self.env):
            worker = PersonalOffboarder()
            worker._next_archive_sweep = 0.0
            return worker

    def test_expire_due_deletes_archive_and_key_then_marks_the_row(self) -> None:
        archive = self.archive_dir / f"{OFFBOARDING_ID}.tar.gz.enc"
        key = self.key_dir / f"{OFFBOARDING_ID}.key"
        archive.write_bytes(b"encrypted")
        key.write_text("deadbeef", encoding="utf-8")
        bridge = SweepBridge([{"id": OFFBOARDING_ID}])

        self.offboarder().expire_due(bridge)

        self.assertFalse(archive.exists())
        self.assertFalse(key.exists())
        table, query, payload = bridge.patches[0]
        self.assertEqual(table, "personal_offboardings")
        self.assertIn(("id", f"eq.{OFFBOARDING_ID}"), query)
        self.assertIn("archive_deleted_at", payload)

    def test_expire_due_is_throttled_to_once_per_interval(self) -> None:
        bridge = SweepBridge([])
        worker = self.offboarder()
        worker.expire_due(bridge)
        worker.expire_due(bridge)
        self.assertEqual(len(bridge.gets), 1)

    def test_expire_due_skips_rows_without_files(self) -> None:
        bridge = SweepBridge([{"id": OFFBOARDING_ID}])
        self.offboarder().expire_due(bridge)
        self.assertEqual(bridge.patches, [])

    def test_expire_due_swallows_supabase_failures(self) -> None:
        bridge = SweepBridge()
        bridge.fail_get = True
        self.offboarder().expire_due(bridge)  # must not raise

    def test_expire_due_ignores_non_uuid_ids(self) -> None:
        bridge = SweepBridge([{"id": "not-a-uuid"}])
        self.offboarder().expire_due(bridge)
        self.assertEqual(bridge.gets[0][0], "personal_offboardings")
        self.assertEqual(bridge.patches, [])


if __name__ == "__main__":
    unittest.main()
