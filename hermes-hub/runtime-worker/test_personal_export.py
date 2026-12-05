"""PersonalExporter packs a workspace into an encrypted takeout archive.

These cover the worker half of "Export my workspace": claim semantics (swallow
non-404, honor the pending+unclaimed guard), the honest failure states the
Settings card renders (container_unavailable, too_large, nothing_to_export),
the read-only archive pipeline shape (tar streams OUT of the container, the
passphrase never appears in argv), the 24h expiry stamp, and the expiry sweep
that deletes files and flips rows to expired.
"""
from __future__ import annotations

import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

import personal_export
from personal_export import PersonalExporter, generate_passphrase

ORG = "00000000-0000-4000-8000-000000000001"
RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
EXPORT_ID = "22222222-2222-4222-8222-222222222222"
USER_ID = "33333333-3333-4333-8333-333333333333"
CONTAINER = "hermes-personal-u-deadbeefdeadbeef-personal-1"


class FakeTarget:
    container_ref = CONTAINER
    workspace_mode = "personal"


class FakeRuntime:
    def __init__(self, with_target=True) -> None:
        self.targets = {RUNTIME_ID: FakeTarget()} if with_target else {}


class FakeBridge:
    user_id = "99999999-9999-4999-8999-999999999999"

    def __init__(self, pending=None, expired=None) -> None:
        self.pending = pending if pending is not None else []
        self.expired = expired if expired is not None else []
        self.patches: list[tuple[str, list, dict]] = []

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        query = query or []
        if method == "PATCH":
            self.patches.append((table, query, payload or {}))
            return [payload]
        if table == "personal_exports":
            if ("status", "eq.pending") in query:
                return self.pending
            if ("status", "eq.ready") in query:
                return self.expired
        if table == "runtime_instances":
            return [{"container_ref": CONTAINER}]
        raise AssertionError(f"unexpected GET {table} {query}")


class RaisingBridge(FakeBridge):
    def __init__(self, status) -> None:
        super().__init__()
        self._status = status

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        error = RuntimeError("http failure")
        error.status = self._status
        raise error


class PatchRaisingBridge(FakeBridge):
    """SELECT succeeds (a pending row exists) but the claiming PATCH fails.

    Regression guard for S6 (20260807 integration review): the claiming
    PATCH used to sit outside claim()'s try/except, so a non-404 failure on
    *this* call — not the SELECT — escaped uncaught into main()'s unguarded
    loop and crash-looped the whole worker.
    """

    def __init__(self, error: BaseException) -> None:
        super().__init__(pending=[row()])
        self._error = error

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        if method == "PATCH":
            raise self._error
        return super().rest(table, method=method, query=query, payload=payload, prefer=prefer)


def row():
    return {"id": EXPORT_ID, "organization_id": ORG, "user_id": USER_ID,
            "runtime_id": RUNTIME_ID, "status": "running"}


class FakeHost:
    """Answers docker + bash pipeline argv; scriptable per-command overrides."""

    def __init__(self, running="true", present=("MEMORY.md", "sessions", "workspace"),
                 du_total=1024, pipeline_ok=True, archive_bytes=b"encrypted") -> None:
        self.running = running
        self.present = present
        self.du_total = du_total
        self.pipeline_ok = pipeline_ok
        self.archive_bytes = archive_bytes
        self.calls: list[list[str]] = []

    def __call__(self, argv, check, capture_output, text, input=None, timeout=None):
        self.calls.append(argv)
        if argv[0] == "bash":
            if not self.pipeline_ok:
                return subprocess.CompletedProcess(argv, 1, stdout="", stderr="enc failed")
            out = argv[2].split("-out ", 1)[1].strip()
            pathlib.Path(out).write_bytes(self.archive_bytes)
            return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")
        if "inspect" in argv:
            code = 0 if self.running in ("true", "false") else 1
            return subprocess.CompletedProcess(argv, code, stdout=f"{self.running}\n", stderr="")
        script = argv[-1]
        if "du -cb" in script:
            return subprocess.CompletedProcess(argv, 0, stdout=f"{self.du_total}\ttotal\n", stderr="")
        if "[ -e " in script:
            listed = "\n".join(self.present)
            return subprocess.CompletedProcess(argv, 0, stdout=f"{listed}\n", stderr="")
        raise AssertionError(f"unexpected argv {argv}")


def exporter(tmp: pathlib.Path, host: FakeHost) -> PersonalExporter:
    instance = PersonalExporter()
    instance.export_dir = tmp
    mock.patch.object(instance, "_run", side_effect=lambda argv, timeout=60, stdin=None: host(
        argv, check=False, capture_output=True, text=True, input=stdin, timeout=timeout,
    )).start()
    return instance


def patched_payload(bridge: FakeBridge) -> dict:
    self_patches = [payload for (_, _, payload) in bridge.patches]
    return self_patches[-1] if self_patches else {}


class ClaimTests(unittest.TestCase):
    def test_claim_returns_claimed_row(self) -> None:
        bridge = FakeBridge(pending=[row()])
        instance = PersonalExporter()
        instance._next_lease_sweep = float("inf")  # isolate: skip the lease sweep for this test
        claimed = instance.claim(bridge)
        self.assertIsNotNone(claimed)
        table, query, payload = bridge.patches[-1]
        self.assertEqual(table, "personal_exports")
        self.assertIn(("status", "eq.pending"), query)
        self.assertIn(("claimed_by", "is.null"), query)
        self.assertEqual(payload["status"], "running")
        self.assertEqual(payload["claimed_by"], bridge.user_id)

    def test_claim_patch_select_excludes_passphrase(self) -> None:
        # L1 regression guard: `return=representation`'s default RETURNING *
        # needs SELECT on every column, but `authenticated` never gets SELECT
        # on `passphrase` (20260807145000_personal_takeout_export.sql:63-67).
        # An explicit `select=` must be present and must not name it, or
        # every claim 403s and crash-loops the worker.
        bridge = FakeBridge(pending=[row()])
        instance = PersonalExporter()
        instance._next_lease_sweep = float("inf")
        instance.claim(bridge)
        _, query, _ = bridge.patches[-1]
        select_values = [value for key, value in query if key == "select"]
        self.assertEqual(len(select_values), 1)
        self.assertNotIn("passphrase", select_values[0].split(","))

    def test_claim_swallows_non_404(self) -> None:
        self.assertIsNone(PersonalExporter().claim(RaisingBridge(500)))

    def test_claim_swallows_404(self) -> None:
        self.assertIsNone(PersonalExporter().claim(RaisingBridge(404)))

    def test_claim_empty_queue(self) -> None:
        self.assertIsNone(PersonalExporter().claim(FakeBridge(pending=[])))

    def test_claim_swallows_patch_non_404(self) -> None:
        error = RuntimeError("http failure")
        error.status = 500
        self.assertIsNone(PersonalExporter().claim(PatchRaisingBridge(error)))

    def test_claim_swallows_patch_404(self) -> None:
        error = RuntimeError("http failure")
        error.status = 404
        self.assertIsNone(PersonalExporter().claim(PatchRaisingBridge(error)))

    def test_claim_swallows_transport_errors_with_no_status(self) -> None:
        # A raw URLError/socket.timeout has no .status attribute at all —
        # getattr(..., "status", None) must not itself raise, and the claim
        # must still degrade to None instead of propagating.
        self.assertIsNone(PersonalExporter().claim(PatchRaisingBridge(TimeoutError("timed out"))))


class LeaseSweepTests(unittest.TestCase):
    """L2: a worker that dies mid-export must not strand the row `running`
    forever — request_personal_export()'s Hub RPC only resets rows that are
    ready/failed/expired, so an un-swept `running` row makes "Prepare
    export" a permanent no-op."""

    def test_first_claim_sweeps_expired_leases(self) -> None:
        bridge = FakeBridge(pending=[])
        PersonalExporter().claim(bridge)
        table, query, payload = bridge.patches[0]
        self.assertEqual(table, "personal_exports")
        self.assertIn(("status", "eq.running"), query)
        self.assertTrue(any(key == "lease_expires_at" and value.startswith("lt.") for key, value in query))
        self.assertEqual(payload["status"], "failed")
        self.assertEqual(payload["error_code"], "worker_timeout")

    def test_sweep_is_throttled_within_interval(self) -> None:
        bridge = FakeBridge(pending=[])
        instance = PersonalExporter()
        instance.claim(bridge)
        count_after_first = len(bridge.patches)
        instance.claim(bridge)
        self.assertEqual(len(bridge.patches), count_after_first)

    def test_sweep_fires_again_after_interval_elapses(self) -> None:
        bridge = FakeBridge(pending=[])
        instance = PersonalExporter()
        instance.claim(bridge)
        count_after_first = len(bridge.patches)
        instance._next_lease_sweep = 0.0  # simulate the interval having elapsed
        instance.claim(bridge)
        self.assertGreater(len(bridge.patches), count_after_first)

    def test_sweep_failure_is_swallowed_and_claim_still_proceeds(self) -> None:
        bridge = PatchRaisingBridge(RuntimeError("boom"))  # no .status attribute at all
        claimed = PersonalExporter().claim(bridge)
        # The claiming PATCH also raises via PatchRaisingBridge, so the net
        # result is still None — but the sweep's own failure must not
        # propagate before we even reach the claim attempt.
        self.assertIsNone(claimed)


class ProcessTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(mock.patch.stopall)

    def test_success_marks_ready_with_expiry_and_passphrase(self) -> None:
        host = FakeHost()
        bridge = FakeBridge()
        exporter(self.tmp, host).process(bridge, FakeRuntime(), row())
        payload = patched_payload(bridge)
        self.assertEqual(payload["status"], "ready")
        self.assertEqual(payload["size_bytes"], len(b"encrypted"))
        self.assertIn("expires_at", payload)
        self.assertRegex(payload["passphrase"], r"^([a-z2-9]{5}-){5}[a-z2-9]{5}$")
        self.assertTrue((self.tmp / f"{EXPORT_ID}.tar.gz.enc").exists())

    def test_passphrase_never_in_argv(self) -> None:
        host = FakeHost()
        bridge = FakeBridge()
        exporter(self.tmp, host).process(bridge, FakeRuntime(), row())
        passphrase = patched_payload(bridge)["passphrase"]
        for argv in host.calls:
            self.assertNotIn(passphrase, " ".join(argv))
        pipeline = next(argv[2] for argv in host.calls if argv[0] == "bash")
        self.assertIn("tar -cz -C /opt/data", pipeline)
        self.assertIn("-pass file:", pipeline)
        # READ-only contract: the tar output streams to the pipe, and nothing
        # in the pipeline writes into the container.
        self.assertNotIn("docker cp", pipeline)

    def test_stopped_container_fails_honestly(self) -> None:
        host = FakeHost(running="false")
        bridge = FakeBridge()
        exporter(self.tmp, host).process(bridge, FakeRuntime(), row())
        payload = patched_payload(bridge)
        self.assertEqual(payload["status"], "failed")
        self.assertEqual(payload["error_code"], "container_unavailable")

    def test_missing_container_fails_honestly(self) -> None:
        host = FakeHost(running="missing")
        bridge = FakeBridge()
        instance = exporter(self.tmp, host)
        bad = row()
        bad["runtime_id"] = None
        instance.process(bridge, FakeRuntime(with_target=False), bad)
        self.assertEqual(patched_payload(bridge)["error_code"], "container_unavailable")

    def test_oversized_workspace_fails_before_tar(self) -> None:
        host = FakeHost(du_total=600 * 1024 * 1024)
        bridge = FakeBridge()
        exporter(self.tmp, host).process(bridge, FakeRuntime(), row())
        payload = patched_payload(bridge)
        self.assertEqual(payload["error_code"], "too_large")
        self.assertFalse(any(argv[0] == "bash" for argv in host.calls))

    def test_oversized_archive_fails_and_removes_file(self) -> None:
        host = FakeHost(archive_bytes=b"x" * 128)
        bridge = FakeBridge()
        instance = exporter(self.tmp, host)
        instance.max_bytes = 64
        # du under the cap, but the archive itself lands over it.
        host.du_total = 10
        instance.process(bridge, FakeRuntime(), row())
        self.assertEqual(patched_payload(bridge)["error_code"], "too_large")
        self.assertFalse((self.tmp / f"{EXPORT_ID}.tar.gz.enc").exists())

    def test_empty_workspace_fails_honestly(self) -> None:
        host = FakeHost(present=())
        bridge = FakeBridge()
        exporter(self.tmp, host).process(bridge, FakeRuntime(), row())
        self.assertEqual(patched_payload(bridge)["error_code"], "nothing_to_export")

    def test_pipeline_failure_marks_failed(self) -> None:
        host = FakeHost(pipeline_ok=False)
        bridge = FakeBridge()
        exporter(self.tmp, host).process(bridge, FakeRuntime(), row())
        self.assertEqual(patched_payload(bridge)["error_code"], "archive_failed")


class ExpiryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(mock.patch.stopall)

    def test_expiry_marks_rows_and_deletes_files(self) -> None:
        bridge = FakeBridge(expired=[{"id": EXPORT_ID}])
        instance = PersonalExporter()
        instance.export_dir = self.tmp
        archive = self.tmp / f"{EXPORT_ID}.tar.gz.enc"
        archive.write_bytes(b"stale")
        instance.expire_due(bridge, now=10_000_000.0)
        self.assertFalse(archive.exists())
        table, query, payload = bridge.patches[-1]
        self.assertEqual(payload["status"], "expired")
        self.assertIsNone(payload["passphrase"])

    def test_expiry_sweep_is_throttled(self) -> None:
        bridge = FakeBridge(expired=[])
        instance = PersonalExporter()
        instance.expire_due(bridge, now=10_000_000.0)
        reads_after_first = len(bridge.patches)
        instance.expire_due(bridge, now=10_000_000.0 + 60)  # within the 15m window
        self.assertEqual(len(bridge.patches), reads_after_first)

    def test_expiry_read_failure_is_swallowed(self) -> None:
        instance = PersonalExporter()
        instance.expire_due(RaisingBridge(500), now=10_000_000.0)  # must not raise


class PassphraseTests(unittest.TestCase):
    def test_shape_and_uniqueness(self) -> None:
        first, second = generate_passphrase(), generate_passphrase()
        self.assertRegex(first, r"^([a-z2-9]{5}-){5}[a-z2-9]{5}$")
        self.assertNotEqual(first, second)
        for ambiguous in "01lio":
            self.assertNotIn(ambiguous, first)


if __name__ == "__main__":
    unittest.main()
