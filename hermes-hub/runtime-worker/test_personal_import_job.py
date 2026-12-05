"""PersonalImportJobHandler ferries a Know Yourself upload into the personal
container and drives the two-stage importer.

These cover the queue half (claim transitions, re-run requests, empty queue),
the pipeline half (docker cp staging + package install, archive→distill
sequencing, progress mirroring with lease renewal, failure bookkeeping), and
the credential rule (Anthropic creds travel by --env-file, never argv). The
broker-side read-only queries (search/stats) are covered at the bottom.
"""
from __future__ import annotations

import json
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

import personal_import_job
from personal_import_job import DATA_DIR, PersonalImportJobHandler, _final_json

ORG = "00000000-0000-4000-8000-000000000001"
RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
JOB_ID = "22222222-2222-4222-8222-222222222222"
USER_ID = "33333333-3333-4333-8333-333333333333"
WORKER_ID = "99999999-9999-4999-8999-999999999999"
CONTAINER = "hermes-personal-u-deadbeefdeadbeef-personal-1"

ARCHIVE_SUMMARY = {
    "counts": {"new": 2, "updated": 0, "unchanged": 0, "redacted_messages": 1},
    "stats": {"approx_tokens": 1234},
    "sources": ["claude"],
}
DISTILL_TOTALS = {"chunk_ok": 3, "facts_retained": 7}


class FakeTarget:
    container_ref = CONTAINER
    workspace_mode = "personal"


class FakeRuntime:
    def __init__(self, with_target=True) -> None:
        self.targets = {RUNTIME_ID: FakeTarget()} if with_target else {}


class FakeBridge:
    user_id = WORKER_ID
    runtime_ids = (RUNTIME_ID,)

    def __init__(self, rows=None, model_rows=None, pref_rows=None) -> None:
        self.rows = rows if rows is not None else []
        self.model_rows = model_rows if model_rows is not None else []
        self.pref_rows = pref_rows if pref_rows is not None else []
        self.gets: list[list] = []
        self.patches: list[tuple[list, dict]] = []

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        if table == "model_connections":
            return self.model_rows
        if table == "workspace_model_preferences":
            return self.pref_rows
        assert table == "personal_import_jobs", table
        if method == "PATCH":
            self.patches.append((query or [], payload or {}))
            if prefer == "return=representation":
                base = self.rows[0] if self.rows else {}
                return [{**base, **(payload or {})}]
            return None
        self.gets.append(query or [])
        return self.rows

    def patch_payloads(self) -> list[dict]:
        return [payload for _query, payload in self.patches]


class FakeDocker:
    """Answers docker cp/exec calls; scriptable per-command failure."""

    def __init__(self, progress=None, fail_on=None) -> None:
        self.calls: list[list[str]] = []
        self.progress = progress if progress is not None else {"stage": "archiving", "new": 1}
        self.fail_on = fail_on or (lambda cmd: False)

    def __call__(self, cmd, check=False, capture_output=True, text=True, timeout=None, input=None):
        self.calls.append(cmd)
        if self.fail_on(cmd):
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="boom")
        if "cat" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(self.progress), stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")


class FakeProcess:
    def __init__(self, rc: int) -> None:
        self.returncode = rc
        self._pending = [None]  # one progress tick before exit
        self.killed = False

    def poll(self):
        if self._pending:
            return self._pending.pop(0)
        return self.returncode

    def kill(self) -> None:
        self.killed = True

    def wait(self, timeout=None):
        return self.returncode


class FakePopenFactory:
    """One scripted (rc, stdout, stderr) per stage; records commands."""

    def __init__(self, stages) -> None:
        self.stages = list(stages)
        self.commands: list[list[str]] = []
        self.env_files: list[str] = []

    def __call__(self, command, stdout=None, stderr=None, text=True):
        spec = self.stages.pop(0)
        self.commands.append(list(command))
        if "--env-file" in command:
            path = command[command.index("--env-file") + 1]
            self.env_files.append(pathlib.Path(path).read_text(encoding="utf-8"))
        stdout.write(spec.get("stdout", ""))
        stderr.write(spec.get("stderr", ""))
        return FakeProcess(spec.get("rc", 0))


def row(status="uploaded", staging_path=None, counts=None, progress=None):
    return {
        "id": JOB_ID,
        "organization_id": ORG,
        "user_id": USER_ID,
        "runtime_id": RUNTIME_ID,
        "status": status,
        "sensitivity_policy": "strict",
        "staging_path": staging_path,
        "progress": progress or {},
        "counts": counts or {},
    }


def handler(staging_root: pathlib.Path) -> PersonalImportJobHandler:
    instance = PersonalImportJobHandler()
    instance.staging_root = staging_root
    instance.sleep = lambda _seconds: None
    return instance


def summary_stdout(payload: dict) -> str:
    return '{"stage": "working"}\n' + json.dumps(payload, indent=2) + "\n"


class FinalJsonTest(unittest.TestCase):
    def test_parses_trailing_indented_summary_after_progress_lines(self) -> None:
        stdout = summary_stdout(ARCHIVE_SUMMARY)
        self.assertEqual(_final_json(stdout), ARCHIVE_SUMMARY)

    def test_raises_when_no_summary_present(self) -> None:
        with self.assertRaises(RuntimeError):
            _final_json("no json here\n")


class ClaimTest(unittest.TestCase):
    def test_uploaded_row_is_claimed_into_archiving(self) -> None:
        bridge = FakeBridge(rows=[row()])
        job = PersonalImportJobHandler().claim(bridge)
        self.assertIsNotNone(job)
        self.assertEqual(job["_previous_status"], "uploaded")
        reap_query, reap_payload = bridge.patches[0]
        self.assertIn(("claimed_by", f"eq.{WORKER_ID}"), reap_query)
        self.assertEqual(reap_payload["status"], "failed")
        claim_query, claim_payload = bridge.patches[1]
        self.assertIn(("status", "eq.uploaded"), claim_query)
        self.assertIn(("claimed_by", "is.null"), claim_query)
        self.assertEqual(claim_payload["status"], "archiving")
        self.assertEqual(claim_payload["claimed_by"], WORKER_ID)
        self.assertIsNotNone(claim_payload["lease_expires_at"])

    def test_rerun_request_is_claimed_into_distilling(self) -> None:
        bridge = FakeBridge(rows=[row(status="archived", counts={"new": 2},
                                      progress={"request_distill": True})])
        job = PersonalImportJobHandler().claim(bridge)
        self.assertEqual(job["_previous_status"], "archived")
        _query, payload = bridge.patches[1]
        self.assertEqual(payload["status"], "distilling")

    def test_queue_filter_selects_uploaded_or_requested_rerun(self) -> None:
        bridge = FakeBridge(rows=[])
        self.assertIsNone(PersonalImportJobHandler().claim(bridge))
        self.assertEqual(len(bridge.patches), 1)  # only the reap
        (query,) = bridge.gets
        self.assertIn(
            ("or", "(status.eq.uploaded,and(status.eq.archived,progress->>request_distill.eq.true))"),
            query,
        )


class ProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.staging_root = pathlib.Path(self.tmp.name)
        self.staging_dir = self.staging_root / USER_ID / JOB_ID
        self.staging_dir.mkdir(parents=True)
        (self.staging_dir / "claude-export.zip").write_bytes(b"PK\x03\x04fake")

    def run_process(self, job, stages, docker=None, bridge=None):
        bridge = bridge or FakeBridge()
        docker = docker or FakeDocker()
        popen = FakePopenFactory(stages)
        with mock.patch("personal_import_job.subprocess.run", docker), \
                mock.patch("personal_import_job.subprocess.Popen", popen):
            handler(self.staging_root).process(bridge, FakeRuntime(), job)
        return bridge, docker, popen

    def fresh_job(self):
        job = row(staging_path=str(self.staging_dir))
        job["_previous_status"] = "uploaded"
        job["status"] = "archiving"
        return job

    def test_fresh_job_runs_archive_then_distill_and_finishes_done(self) -> None:
        bridge, docker, popen = self.run_process(self.fresh_job(), [
            {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
            {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
        ])

        # Package + staging both travel by docker cp.
        cp_calls = [call for call in docker.calls if call[1] == "cp"]
        self.assertTrue(any(call[2].endswith("/personal_import") for call in cp_calls))
        self.assertTrue(any(call[3] == f"{CONTAINER}:{DATA_DIR}/staging/{JOB_ID}/" for call in cp_calls))

        archive_cmd, distill_cmd = popen.commands
        self.assertIn("archive", archive_cmd)
        self.assertIn(f"{DATA_DIR}/staging/{JOB_ID}/claude-export.zip", archive_cmd)
        self.assertIn(DATA_DIR, archive_cmd)
        self.assertIn("distill", distill_cmd)
        self.assertIn("--policy", distill_cmd)
        self.assertEqual(distill_cmd[distill_cmd.index("--policy") + 1], "strict")
        self.assertEqual(distill_cmd[distill_cmd.index("--actor-id") + 1], USER_ID)
        self.assertEqual(distill_cmd[distill_cmd.index("--engine") + 1], "openai")

        payloads = bridge.patch_payloads()
        archived = next(p for p in payloads if p.get("status") == "archived")
        self.assertEqual(archived["counts"], ARCHIVE_SUMMARY["counts"])
        self.assertEqual(archived["sources"], ["claude"])
        self.assertTrue(any(p.get("status") == "distilling" for p in payloads))
        done = payloads[-1]
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["facts_retained"], 7)
        self.assertIsNone(done["error"])

    def test_distill_uses_owners_deepseek_model(self) -> None:
        bridge = FakeBridge(
            model_rows=[{"default_model": "deepseek-v4-flash"}],
            pref_rows=[{
                "model_source": "personal",
                "personal_model_connection_id": "33333333-3333-4333-8333-333333333333",
            }],
        )
        bridge, _docker, popen = self.run_process(
            self.fresh_job(),
            [
                {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
                {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
            ],
            bridge=bridge,
        )
        distill_cmd = popen.commands[1]
        self.assertEqual(
            distill_cmd[distill_cmd.index("--model") + 1],
            "deepseek-v4-flash",
        )

    def test_distill_ignores_deepseek_key_until_workspace_is_routed_to_it(self) -> None:
        # Connected key but the personal workspace still routes to the company
        # upstream: using deepseek would 400 at Codex, so distill must stay on
        # the company fallback until the user opts into their own key.
        bridge = FakeBridge(
            model_rows=[{"default_model": "deepseek-v4-flash"}],
            pref_rows=[],
        )
        bridge, _docker, popen = self.run_process(
            self.fresh_job(),
            [
                {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
                {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
            ],
            bridge=bridge,
        )
        distill_cmd = popen.commands[1]
        self.assertEqual(
            distill_cmd[distill_cmd.index("--model") + 1],
            "openai-codex/gpt-5.6-luna",
        )

    def test_distill_falls_back_to_company_codex_without_deepseek_key(self) -> None:
        bridge, _docker, popen = self.run_process(
            self.fresh_job(),
            [
                {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
                {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
            ],
        )
        distill_cmd = popen.commands[1]
        self.assertEqual(
            distill_cmd[distill_cmd.index("--model") + 1],
            "openai-codex/gpt-5.6-luna",
        )

    def test_distill_honors_routable_company_model_override(self) -> None:
        with mock.patch.dict(
            "os.environ",
            {"HERMES_IMPORT_MODEL": "openai-codex/gpt-5.6-sol"},
        ):
            handler(self.staging_root).import_model = "openai-codex/gpt-5.6-sol"
            bridge, _docker, popen = self.run_process(
                self.fresh_job(),
                [
                    {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
                    {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
                ],
            )
        distill_cmd = popen.commands[1]
        self.assertEqual(
            distill_cmd[distill_cmd.index("--model") + 1],
            "openai-codex/gpt-5.6-sol",
        )

    def test_progress_ticks_mirror_progress_and_renew_lease(self) -> None:
        docker = FakeDocker(progress={"stage": "archiving", "new": 42})
        bridge, _docker, _popen = self.run_process(self.fresh_job(), [
            {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
            {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
        ], docker=docker)
        mirrored = [p for p in bridge.patch_payloads() if "progress" in p]
        self.assertTrue(mirrored)
        self.assertEqual(mirrored[0]["progress"], {"stage": "archiving", "new": 42})
        self.assertIn("lease_expires_at", mirrored[0])

    def test_sync_memory_argv_has_single_docker_and_done_has_no_unknown_column(self) -> None:
        bridge, docker, _popen = self.run_process(
            self.fresh_job(),
            [
                {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
                {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
            ],
        )
        sync = next(cmd for cmd in docker.calls if "sync-memory" in cmd)
        # _exec_prefix already carries docker_bin; _docker() prepends it again,
        # so the argv must start with the exec subcommand exactly once.
        self.assertEqual(sync[0], "docker")
        self.assertEqual(sync[1], "exec")
        self.assertIn("--user", sync)
        # personal_import_jobs has no memory_synced column; patching it made
        # every successful import fail with PostgREST 400.
        done = bridge.patch_payloads()[-1]
        self.assertNotIn("memory_synced", done)

    def test_failed_archive_stage_marks_row_failed(self) -> None:
        bridge, _docker, _popen = self.run_process(self.fresh_job(), [
            {"rc": 1, "stdout": "", "stderr": "unsupported input: virus.exe"},
        ])
        failed = bridge.patch_payloads()[-1]
        self.assertEqual(failed["status"], "failed")
        self.assertIn("archive stage failed", failed["error"])
        self.assertIn("unsupported input", failed["error"])
        # Staging stays on the host so a retry can restage.
        self.assertTrue((self.staging_dir / "claude-export.zip").exists())

    def test_rerun_with_completed_archive_distills_only(self) -> None:
        job = row(status="distilling", staging_path=str(self.staging_dir),
                  counts=ARCHIVE_SUMMARY["counts"], progress={"request_distill": True})
        job["_previous_status"] = "archived"
        bridge, docker, popen = self.run_process(job, [
            {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
        ])
        self.assertEqual(len(popen.commands), 1)
        self.assertIn("distill", popen.commands[0])
        cp_targets = [call[3] for call in docker.calls if call[1] == "cp"]
        self.assertFalse(any("staging" in target for target in cp_targets))
        self.assertEqual(bridge.patch_payloads()[-1]["status"], "done")

    def test_rerun_without_archive_restages_and_archives_first(self) -> None:
        job = row(status="distilling", staging_path=str(self.staging_dir),
                  counts={}, progress={"request_distill": True})
        job["_previous_status"] = "archived"
        bridge, _docker, popen = self.run_process(job, [
            {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
            {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
        ])
        self.assertEqual(len(popen.commands), 2)
        self.assertTrue(any(p.get("status") == "archiving" for p in bridge.patch_payloads()))
        self.assertEqual(bridge.patch_payloads()[-1]["status"], "done")

    def test_staging_path_outside_upload_root_fails_without_running_stages(self) -> None:
        job = row(staging_path="/etc")
        job["_previous_status"] = "uploaded"
        bridge, _docker, popen = self.run_process(job, [])
        self.assertEqual(popen.commands, [])
        failed = bridge.patch_payloads()[-1]
        self.assertEqual(failed["status"], "failed")
        self.assertIn("upload directory", failed["error"])

    def test_missing_container_fails_cleanly(self) -> None:
        bridge = FakeBridge()
        with mock.patch("personal_import_job.subprocess.run", FakeDocker()), \
                mock.patch("personal_import_job.subprocess.Popen", FakePopenFactory([])):
            handler(self.staging_root).process(bridge, FakeRuntime(with_target=False), self.fresh_job())
        failed = bridge.patch_payloads()[-1]
        self.assertEqual(failed["status"], "failed")
        self.assertIn("container", failed["error"])

    def test_anthropic_credentials_travel_by_env_file_not_argv(self) -> None:
        with mock.patch.dict(personal_import_job.os.environ, {
            "ANTHROPIC_API_KEY": "sk-ant-sekrit",
            "ANTHROPIC_BASE_URL": "http://model-gateway:8787",
        }):
            _bridge, _docker, popen = self.run_process(self.fresh_job(), [
                {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
                {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
            ])
        distill_cmd = popen.commands[1]
        self.assertIn("--env-file", distill_cmd)
        for argument in distill_cmd:
            self.assertNotIn("sk-ant-sekrit", argument)
        self.assertEqual(len(popen.env_files), 1)
        self.assertIn("ANTHROPIC_API_KEY=sk-ant-sekrit", popen.env_files[0])
        self.assertIn("ANTHROPIC_BASE_URL=http://model-gateway:8787", popen.env_files[0])

    def test_without_credentials_no_env_file_is_passed(self) -> None:
        with mock.patch.dict(personal_import_job.os.environ, {}, clear=False):
            personal_import_job.os.environ.pop("ANTHROPIC_API_KEY", None)
            personal_import_job.os.environ.pop("ANTHROPIC_BASE_URL", None)
            _bridge, _docker, popen = self.run_process(self.fresh_job(), [
                {"rc": 0, "stdout": summary_stdout(ARCHIVE_SUMMARY)},
                {"rc": 0, "stdout": summary_stdout(DISTILL_TOTALS)},
            ])
        self.assertNotIn("--env-file", popen.commands[1])


class BrokerQueryTest(unittest.TestCase):
    """HermesRuntime's read-only personal_import queries (search/stats)."""

    def setUp(self) -> None:
        import hermes_runtime_worker

        self.worker = hermes_runtime_worker

    def test_search_command_shape(self) -> None:
        command = self.worker.HermesRuntime._personal_import_query_command(
            FakeTarget(), {"operation": "search", "request": {"query": "hawala fees", "limit": 5}},
        )
        self.assertEqual(command[:2], ["docker", "exec"])
        self.assertIn(CONTAINER, command)
        self.assertIn("search", command)
        self.assertIn("hawala fees", command)
        self.assertEqual(command[command.index("--limit") + 1], "5")
        self.assertIn("--data-dir", command)

    def test_search_rejects_option_shaped_query(self) -> None:
        with self.assertRaises(RuntimeError):
            self.worker.HermesRuntime._personal_import_query_command(
                FakeTarget(), {"operation": "search", "request": {"query": "--rm", "limit": 5}},
            )

    def test_stats_command_has_no_query(self) -> None:
        command = self.worker.HermesRuntime._personal_import_query_command(
            FakeTarget(), {"operation": "stats", "request": {}},
        )
        self.assertIn("stats", command)
        self.assertNotIn("--limit", command)

    def test_memory_update_maps_to_update_memory_cli(self) -> None:
        command = self.worker.HermesRuntime._personal_import_query_command(
            FakeTarget(),
            {
                "operation": "memory_update",
                "request": {
                    "memory_id": "11111111-1111-4111-8111-111111111111",
                    "content": "updated fact",
                    "status": "hidden",
                },
            },
        )
        self.assertIn("update-memory", command)
        self.assertNotIn("memory_update", command)
        self.assertEqual(command[command.index("--id") + 1], "11111111-1111-4111-8111-111111111111")
        self.assertEqual(command[command.index("--status") + 1], "hidden")

    def test_memory_delete_maps_to_delete_memory_cli(self) -> None:
        command = self.worker.HermesRuntime._personal_import_query_command(
            FakeTarget(),
            {"operation": "memory_delete", "request": {"memory_id": "11111111-1111-4111-8111-111111111111"}},
        )
        self.assertIn("delete-memory", command)
        self.assertNotIn("memory_delete", command)
        self.assertEqual(command[command.index("--id") + 1], "11111111-1111-4111-8111-111111111111")

    def test_unsupported_operation_is_rejected(self) -> None:
        with self.assertRaises(RuntimeError):
            self.worker.HermesRuntime._personal_import_query_command(
                FakeTarget(), {"operation": "drop", "request": {}},
            )

    def test_search_result_is_shaped_and_capped(self) -> None:
        stdout = json.dumps([
            {"conv_id": "c1", "source": "claude", "title": "t", "role": "user",
             "ts": "2026-01-01", "snippet": "hello [world]", "extra": "dropped"},
            "not-a-dict",
        ])
        result = self.worker.HermesRuntime._personal_import_result("search", stdout)
        self.assertEqual(len(result["results"]), 1)
        self.assertEqual(result["results"][0]["conv_id"], "c1")
        self.assertNotIn("extra", result["results"][0])

    def test_stats_result_is_shaped(self) -> None:
        stdout = json.dumps({"sources": {"claude": {"messages": 3}},
                             "total_chars": 99, "approx_tokens": 33})
        result = self.worker.HermesRuntime._personal_import_result("stats", stdout)
        self.assertEqual(result["stats"]["total_chars"], 99)
        self.assertEqual(result["stats"]["approx_tokens"], 33)
        self.assertEqual(result["stats"]["sources"], {"claude": {"messages": 3}})

    def test_invalid_output_raises_connection_failure(self) -> None:
        with self.assertRaises(self.worker.ConnectionFailure):
            self.worker.HermesRuntime._personal_import_result("search", "not json")


if __name__ == "__main__":
    unittest.main()
