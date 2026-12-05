"""CompanyBaseRefresher re-snapshots the shared /opt/company-base source tree.

The container side is faked at the `_exec_tar` seam (real tar bytes, no
docker); the host side runs for real in a temp HERMES_RUNTIME_ROOT, including
the actual refresh-company-manifest.py subprocess, so the MANIFEST the tests
assert on is the one production writes.
"""
from __future__ import annotations

import io
import os
import pathlib
import tarfile
import tempfile
import time
import unittest
from unittest import mock

from refresh_company_base import CompanyBaseError, CompanyBaseRefresher

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"


def make_tar(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as handle:
        for name, content in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            handle.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


class FakeTarget:
    runtime_id = RUNTIME_ID
    container_ref = "hermes-marlon-company"
    workspace_mode = "company"


class FakePersonalTarget:
    runtime_id = "22222222-2222-4222-8222-222222222222"
    container_ref = "hermes-marlon-personal"
    workspace_mode = "personal"


class FakeRuntime:
    def __init__(self, targets) -> None:
        self.targets = {target.runtime_id: target for target in targets}


class FakeBridge:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        self.calls.append((table, payload or {}))
        return "33333333-3333-4333-8333-333333333333"


class RefresherTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.allowlist = self.root / "company-base" / "company-base-allowlist.txt"
        env = {
            "HERMES_RUNTIME_ROOT": self.tmp.name,
            "HERMES_COMPANY_BASE_ALLOWLIST": str(self.allowlist),
        }
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write_allowlist(self, lines: str) -> None:
        self.allowlist.parent.mkdir(parents=True, exist_ok=True)
        self.allowlist.write_text(lines, encoding="utf-8")

    def refresher(self, archives: dict[tuple[str, tuple[str, ...]], bytes | None]) -> CompanyBaseRefresher:
        refresher = CompanyBaseRefresher(clock=lambda: 0.0)
        refresher._exec_tar = (  # type: ignore[method-assign]
            lambda target, directory, names: archives.get((directory, tuple(names)))
        )
        return refresher

    # -------------------------------------------------------------- snapshot

    def test_refresh_snapshots_knowledge_and_allowlisted_skills(self) -> None:
        self.write_allowlist("# curated\nhawala\nmissing-skill\n")
        refresher = self.refresher({
            ("/opt/data", ("knowledge",)): make_tar(
                {"knowledge/INDEX.md": b"# v3\n", "knowledge/knowledge/3-refunds.md": b"body\n"}
            ),
            ("/opt/data/skills", ("hawala",)): make_tar(
                {"hawala/company-brain-search/SKILL.md": b"skill\n"}
            ),
            ("/opt/data/skills", ("missing-skill",)): None,
        })
        bridge = FakeBridge()
        result = refresher.refresh_all(bridge, FakeRuntime([FakeTarget()]))

        base = refresher.base_root()
        self.assertIsNotNone(result)
        self.assertTrue((base / "knowledge" / "INDEX.md").is_file())
        self.assertTrue((base / "skills" / "hawala" / "company-brain-search" / "SKILL.md").is_file())
        self.assertTrue((base / "MANIFEST.sha256").is_file())
        self.assertEqual(result["file_count"], 3)
        self.assertEqual(len(result["manifest_sha"]), 64)
        # Every file in the tree is listed in the manifest the containers verify.
        manifest = (base / "MANIFEST.sha256").read_text(encoding="utf-8")
        self.assertIn("./knowledge/INDEX.md", manifest)
        table, payload = bridge.calls[-1]
        self.assertEqual(table, "rpc/record_company_base_refresh")
        self.assertEqual(payload["target_runtime_id"], RUNTIME_ID)
        self.assertEqual(payload["target_file_count"], 3)

    def test_refresh_replaces_previous_snapshot_subtrees(self) -> None:
        self.write_allowlist("hawala\n")
        base = pathlib.Path(self.tmp.name) / "company-base" / "hawala-current"
        (base / "knowledge").mkdir(parents=True)
        (base / "knowledge" / "stale.md").write_text("old", encoding="utf-8")
        (base / "SOUL.md").write_text("keep me", encoding="utf-8")
        refresher = self.refresher({
            ("/opt/data", ("knowledge",)): make_tar({"knowledge/fresh.md": b"new\n"}),
            ("/opt/data/skills", ("hawala",)): make_tar({"hawala/SKILL.md": b"s\n"}),
        })
        refresher.refresh_all(FakeBridge(), FakeRuntime([FakeTarget()]))
        self.assertFalse((base / "knowledge" / "stale.md").exists())
        self.assertTrue((base / "knowledge" / "fresh.md").is_file())
        # Top-level provision-time files keep today's behavior — untouched.
        self.assertEqual((base / "SOUL.md").read_text(encoding="utf-8"), "keep me")

    def test_missing_allowlist_leaves_existing_skills_untouched(self) -> None:
        base = pathlib.Path(self.tmp.name) / "company-base" / "hawala-current"
        (base / "skills").mkdir(parents=True)
        (base / "skills" / "existing.md").write_text("keep", encoding="utf-8")
        refresher = self.refresher({
            ("/opt/data", ("knowledge",)): make_tar({"knowledge/a.md": b"a\n"}),
        })
        result = refresher.refresh_all(FakeBridge(), FakeRuntime([FakeTarget()]))
        self.assertIsNotNone(result)
        self.assertTrue((base / "skills" / "existing.md").is_file())

    def test_first_run_with_no_active_release_snapshots_skills_only(self) -> None:
        self.write_allowlist("hawala\n")
        refresher = self.refresher({
            ("/opt/data", ("knowledge",)): None,  # no knowledge dir yet
            ("/opt/data/skills", ("hawala",)): make_tar({"hawala/SKILL.md": b"s\n"}),
        })
        result = refresher.refresh_all(FakeBridge(), FakeRuntime([FakeTarget()]))
        base = refresher.base_root()
        self.assertIsNotNone(result)
        self.assertFalse((base / "knowledge").exists())
        self.assertTrue((base / "skills" / "hawala" / "SKILL.md").is_file())

    # -------------------------------------------------------------- security

    def test_safe_extract_refuses_traversal(self) -> None:
        evil = make_tar({"knowledge/../../evil.md": b"x"})
        with self.assertRaises(CompanyBaseError):
            CompanyBaseRefresher._safe_extract(evil, pathlib.Path(self.tmp.name))

    def test_safe_extract_skips_symlinks(self) -> None:
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as handle:
            link = tarfile.TarInfo("knowledge/link.md")
            link.type = tarfile.SYMTYPE
            link.linkname = "/etc/passwd"
            handle.addfile(link)
        extracted = CompanyBaseRefresher._safe_extract(
            buffer.getvalue(), pathlib.Path(self.tmp.name)
        )
        self.assertEqual(extracted, 0)
        self.assertFalse((pathlib.Path(self.tmp.name) / "knowledge" / "link.md").exists())

    def test_allowlist_rejects_unsafe_entries(self) -> None:
        self.write_allowlist("good-skill\n../escape\nnested/ok\na/b/c\n")
        refresher = CompanyBaseRefresher()
        self.assertEqual(refresher._allowlist(), ["good-skill", "nested/ok"])

    # ---------------------------------------------------------------- timing

    def test_due_guarded_by_manifest_mtime(self) -> None:
        refresher = CompanyBaseRefresher(clock=lambda: 1000.0)
        base = refresher.base_root()
        base.mkdir(parents=True)
        manifest = base / "MANIFEST.sha256"
        manifest.write_text("", encoding="utf-8")
        self.assertFalse(refresher.due())  # fresh manifest, restart-safe
        old = time.time() - 25 * 3600
        os.utime(manifest, (old, old))
        refresher = CompanyBaseRefresher(clock=lambda: 1000.0)
        self.assertTrue(refresher.due())

    def test_due_when_manifest_missing(self) -> None:
        self.assertTrue(CompanyBaseRefresher(clock=lambda: 0.0).due())

    # ------------------------------------------------------------- dispatch

    def test_refresh_after_job_only_for_brain_releases(self) -> None:
        refresher = CompanyBaseRefresher()
        with mock.patch.object(refresher, "refresh_all") as refreshed:
            refresher.refresh_after_job(None, None, {"request": {"kind": "config"}})
            refreshed.assert_not_called()
            refresher.refresh_after_job(None, None, {"request": {"kind": "brain_release"}})
            refreshed.assert_called_once()

    def test_no_company_target_is_a_logged_skip(self) -> None:
        refresher = self.refresher({})
        result = refresher.refresh_all(FakeBridge(), FakeRuntime([FakePersonalTarget()]))
        self.assertIsNone(result)

    def test_record_failure_never_raises(self) -> None:
        self.write_allowlist("hawala\n")

        class FailingBridge:
            def rest(self, *args, **kwargs):
                raise RuntimeError("supabase down")

        refresher = self.refresher({
            ("/opt/data", ("knowledge",)): make_tar({"knowledge/a.md": b"a\n"}),
            ("/opt/data/skills", ("hawala",)): make_tar({"hawala/SKILL.md": b"s\n"}),
        })
        result = refresher.refresh_all(FailingBridge(), FakeRuntime([FakeTarget()]))
        self.assertIsNotNone(result)  # the snapshot itself still landed


if __name__ == "__main__":
    unittest.main()
