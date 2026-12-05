"""BrainReleaseApplier materialises an approved release into the company runtime.

Everything crosses the container boundary through `docker exec --user 0:0`
(the volume is 0700/uid-mapped, invisible to the worker user), and item content
is fetched from Supabase and hash-verified before a byte is written. These
cover the write sequence, integrity/manifest hardening, the status flips, and
the worker-loop dispatch between the two company-config appliers.
"""
from __future__ import annotations

import hashlib
import json
import subprocess
import unittest
from unittest import mock

import apply_brain_release
from apply_brain_release import BrainReleaseApplier, BrainReleaseError

ORG = "00000000-0000-4000-8000-000000000001"
RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
RELEASE_ID = "22222222-2222-4222-8222-222222222222"
OLD_RELEASE_ID = "33333333-3333-4333-8333-333333333333"
CAND_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
CAND_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class FakeTarget:
    container_ref = "hermes-marlon-company"
    workspace_mode = "company"


class FakeRuntime:
    def __init__(self) -> None:
        self.targets = {RUNTIME_ID: FakeTarget()}
        self.health_checks = 0

    def target(self, job):
        return self.targets[job["runtime_id"]]

    def health_target(self, target) -> None:
        self.health_checks += 1


class FakeBridge:
    def __init__(self, release, items) -> None:
        self.release = release
        self.items = items
        self.patches: list[tuple[str, list, dict]] = []

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        if method == "PATCH":
            self.patches.append((table, query or [], payload or {}))
            return []
        if table == "company_brain_releases":
            return [self.release]
        if table == "company_brain_release_items":
            return self.items
        raise AssertionError(f"unexpected GET {table}")


def release_fixture():
    content_a = "Refunds over 48h escalate to ops."
    content_b = "1. Pause corridor. 2. Notify partner."
    items = [
        {"id": "44444444-4444-4444-8444-444444444444", "candidate_id": CAND_A,
         "item_kind": "knowledge", "title": "Refund policy", "content": content_a,
         "content_hash": sha(content_a)},
        {"id": "55555555-5555-4555-8555-555555555555", "candidate_id": CAND_B,
         "item_kind": "workflow", "title": "Corridor cutover", "content": content_b,
         "content_hash": sha(content_b)},
    ]
    release = {
        "id": RELEASE_ID, "organization_id": ORG, "version": 3, "status": "approved",
        "title": "Refunds + corridors", "approved_at": "2026-08-07T04:00:00Z",
        "manifest": {"items": [
            {"candidate_id": CAND_A, "item_kind": "knowledge", "title": "Refund policy",
             "content_hash": sha(content_a), "path": "knowledge/knowledge/3-refund-policy.md",
             "credited_to": "admin@example.com"},
            {"candidate_id": CAND_B, "item_kind": "workflow", "title": "Corridor cutover",
             "content_hash": sha(content_b), "path": "knowledge/workflow/3-corridor-cutover.md"},
        ]},
    }
    return release, items


def job_fixture(operation="apply", retire=OLD_RELEASE_ID):
    return {
        "id": "66666666-6666-4666-8666-666666666666",
        "organization_id": ORG,
        "runtime_id": RUNTIME_ID,
        "operation": operation,
        "request": {
            "schema_version": 1, "kind": "brain_release",
            "release_id": RELEASE_ID, "version": 3, "retire_release_id": retire,
            "approved_by_name": "ops@example.com",
        },
    }


class FakeDocker:
    """Records every docker exec; answers --rebuild with an indexed count."""

    def __init__(self, indexed=2, fail_on=None) -> None:
        self.indexed = indexed
        self.fail_on = fail_on or (lambda cmd: False)
        self.calls: list[tuple[list[str], str | None]] = []

    def __call__(self, cmd, check, capture_output, text, input=None, timeout=None):
        self.calls.append((cmd, input))
        if self.fail_on(cmd):
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="boom")
        stdout = json.dumps({"indexed": self.indexed}) if "--rebuild" in cmd else ""
        return subprocess.CompletedProcess(cmd, 0, stdout=stdout, stderr="")

    def shell_scripts(self) -> list[str]:
        return [cmd[cmd.index("sh") + 2] for cmd, _ in self.calls if "sh" in cmd]


class ApplyTests(unittest.TestCase):
    def apply(self, docker: FakeDocker, job=None):
        release, items = release_fixture()
        bridge = FakeBridge(release, items)
        runtime = FakeRuntime()
        applier = BrainReleaseApplier()
        with mock.patch.object(apply_brain_release.subprocess, "run", docker):
            result = applier.apply(bridge, runtime, job or job_fixture())
        return bridge, runtime, result

    def test_happy_path_writes_promotes_indexes_and_flips(self) -> None:
        docker = FakeDocker()
        bridge, runtime, result = self.apply(docker)

        writes = {cmd_input for _, cmd_input in docker.calls if cmd_input}
        self.assertTrue(any("brain_item_id: 44444444" in (w or "") for w in writes))
        self.assertTrue(any("# Company Brain — release v3" in (w or "") for w in writes))
        self.assertTrue(any("name: company-brain-search" in (w or "") for w in writes))
        # Provenance frontmatter: credit from the manifest, approver from the job.
        self.assertTrue(any('credited_to: "admin@example.com"' in (w or "") for w in writes))
        self.assertTrue(any('approved_by: "ops@example.com"' in (w or "") for w in writes))
        self.assertTrue(any("source: learning" in (w or "") for w in writes))
        self.assertTrue(any("credited to admin@example.com" in (w or "") for w in writes))

        scripts = " || ".join(docker.shell_scripts())
        self.assertIn(".staging-v3", scripts)
        self.assertIn("rm -rf instruction knowledge workflow example INDEX.md", scripts)
        self.assertIn("chmod -R a+rX", scripts)

        # Old release retired first, new one activated, candidates published.
        tables = [table for table, _, _ in bridge.patches]
        self.assertEqual(
            tables,
            ["company_brain_releases", "company_brain_releases", "company_learning_candidates"],
        )
        retire_query = dict(bridge.patches[0][1])
        self.assertEqual(retire_query["id"], f"eq.{OLD_RELEASE_ID}")
        self.assertEqual(bridge.patches[0][2]["status"], "retired")
        self.assertEqual(bridge.patches[1][2]["status"], "active")
        publish_query = dict(bridge.patches[2][1])
        self.assertIn(CAND_A, publish_query["id"])
        self.assertEqual(bridge.patches[2][2]["status"], "published")

        self.assertEqual(runtime.health_checks, 1)
        self.assertEqual(result["indexed"], 2)
        self.assertEqual(result["files_written"], 3)

    def test_rollback_operation_uses_same_write_path(self) -> None:
        docker = FakeDocker()
        _, _, result = self.apply(docker, job=job_fixture(operation="rollback", retire=None))
        self.assertEqual(result["version"], 3)
        self.assertIsNone(result["retired_release_id"])

    def test_integrity_mismatch_stops_before_any_container_write(self) -> None:
        release, items = release_fixture()
        items[0]["content"] = "tampered"
        bridge = FakeBridge(release, items)
        docker = FakeDocker()
        with mock.patch.object(apply_brain_release.subprocess, "run", docker):
            with self.assertRaises(BrainReleaseError) as caught:
                BrainReleaseApplier().apply(bridge, FakeRuntime(), job_fixture())
        self.assertEqual(caught.exception.error_code, "brain_release_integrity")
        self.assertEqual(docker.calls, [])
        self.assertEqual(bridge.patches, [])

    def test_unsafe_manifest_path_is_rejected(self) -> None:
        release, items = release_fixture()
        release["manifest"]["items"][0]["path"] = "knowledge/knowledge/../../etc/passwd.md"
        bridge = FakeBridge(release, items)
        with self.assertRaises(BrainReleaseError) as caught:
            BrainReleaseApplier().apply(bridge, FakeRuntime(), job_fixture())
        self.assertEqual(caught.exception.error_code, "brain_release_manifest_invalid")

    def test_index_count_mismatch_fails_before_status_flips(self) -> None:
        docker = FakeDocker(indexed=1)
        release, items = release_fixture()
        bridge = FakeBridge(release, items)
        with mock.patch.object(apply_brain_release.subprocess, "run", docker):
            with self.assertRaises(BrainReleaseError) as caught:
                BrainReleaseApplier().apply(bridge, FakeRuntime(), job_fixture())
        self.assertEqual(caught.exception.error_code, "brain_release_index")
        self.assertEqual(bridge.patches, [])

    def test_promote_failure_reports_container_write(self) -> None:
        docker = FakeDocker(fail_on=lambda cmd: any("rm -rf instruction" in part for part in cmd))
        release, items = release_fixture()
        bridge = FakeBridge(release, items)
        with mock.patch.object(apply_brain_release.subprocess, "run", docker):
            with self.assertRaises(BrainReleaseError) as caught:
                BrainReleaseApplier().apply(bridge, FakeRuntime(), job_fixture())
        self.assertEqual(caught.exception.error_code, "brain_release_container_write")
        self.assertEqual(bridge.patches, [])

    def test_version_mismatch_is_rejected(self) -> None:
        release, items = release_fixture()
        bridge = FakeBridge(release, items)
        job = job_fixture()
        job["request"]["version"] = 9
        with self.assertRaises(BrainReleaseError) as caught:
            BrainReleaseApplier().apply(bridge, FakeRuntime(), job)
        self.assertEqual(caught.exception.error_code, "brain_release_mismatch")

    def test_mark_failed_targets_only_the_approved_release(self) -> None:
        release, items = release_fixture()
        bridge = FakeBridge(release, items)
        BrainReleaseApplier().mark_failed(bridge, job_fixture()["request"])
        table, query, payload = bridge.patches[0]
        self.assertEqual(table, "company_brain_releases")
        self.assertEqual(dict(query)["status"], "eq.approved")
        self.assertEqual(payload["status"], "failed")


class DispatchTests(unittest.TestCase):
    """process_company_config_job routes by request.kind and fails honestly."""

    def _worker(self):
        import importlib.util
        import pathlib

        path = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
        spec = importlib.util.spec_from_file_location("hermes_runtime_worker_brain_test", path)
        assert spec and spec.loader
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_brain_release_job_goes_to_brain_applier(self) -> None:
        worker = self._worker()
        finished: list[dict] = []
        bridge = mock.Mock()
        bridge.finish_company_config = lambda job, result=None, error_code=None: finished.append(
            {"result": result, "error_code": error_code}
        )
        brain = mock.Mock()
        brain.apply.return_value = {"ok": True}
        worker.process_company_config_job(bridge, mock.Mock(), brain, mock.Mock(), job_fixture())
        brain.apply.assert_called_once()
        self.assertEqual(finished, [{"result": {"ok": True}, "error_code": None}])

    def test_plain_config_job_without_config_path_fails_with_code(self) -> None:
        worker = self._worker()
        finished: list[dict] = []
        bridge = mock.Mock()
        bridge.finish_company_config = lambda job, result=None, error_code=None: finished.append(
            {"result": result, "error_code": error_code}
        )
        applier = mock.Mock()
        applier.apply.side_effect = RuntimeError("Company configuration apply path is not installed")
        brain = mock.Mock()
        job = {"id": "x", "operation": "apply", "request": {"schema_version": 1, "config": {}}}
        worker.process_company_config_job(bridge, applier, brain, mock.Mock(), job)
        self.assertEqual(finished[0]["error_code"], "config_apply_failed")
        brain.apply.assert_not_called()
        brain.mark_failed.assert_not_called()

    def test_brain_release_failure_marks_release_failed(self) -> None:
        worker = self._worker()
        bridge = mock.Mock()
        brain = mock.Mock()
        brain.apply.side_effect = BrainReleaseError("brain_release_index", "boom")
        worker.process_company_config_job(bridge, mock.Mock(), brain, mock.Mock(), job_fixture())
        bridge.finish_company_config.assert_called_once()
        self.assertEqual(
            bridge.finish_company_config.call_args.kwargs["error_code"], "brain_release_index"
        )
        brain.mark_failed.assert_called_once()


if __name__ == "__main__":
    unittest.main()
