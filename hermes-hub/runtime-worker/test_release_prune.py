"""Behavioral release-retention tests for deploy/prune-successful-releases.py."""

from __future__ import annotations

import importlib.machinery
import importlib.util
import json
import os
import pathlib
import stat
import tempfile
import unittest


REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "deploy" / "prune-successful-releases.py"
SPEC = importlib.util.spec_from_loader(
    "prune_successful_releases_test",
    importlib.machinery.SourceFileLoader(
        "prune_successful_releases_test",
        str(SCRIPT),
    ),
)
PRUNER = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(PRUNER)


class SuccessfulReleaseRetentionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = pathlib.Path(self.temp.name) / "hermes-hub-test"
        self.releases = self.base / "releases"
        self.releases.mkdir(parents=True)

    def release(self, stamp: str, *, successful: bool) -> pathlib.Path:
        path = self.releases / stamp
        path.mkdir()
        (path / "artifact.txt").write_text(stamp, encoding="utf-8")
        if successful:
            (path / PRUNER.SUCCESS_MARKER).write_text(
                json.dumps({
                    "git_sha": "abcdef1",
                    "schema": 1,
                    "stamp": stamp,
                    "successful": True,
                }) + "\n",
                encoding="utf-8",
            )
        return path

    def activate(self, release: pathlib.Path) -> None:
        (self.base / "current").symlink_to(release)

    def test_failed_newer_dirs_never_displace_successful_rollback_slots(self) -> None:
        oldest_good = self.release("20260801T010101Z", successful=True)
        second_good = self.release("20260802T010101Z", successful=True)
        previous_good = self.release("20260803T010101Z", successful=True)
        failed_one = self.release("20260804T010101Z", successful=False)
        failed_two = self.release("20260805T010101Z", successful=False)
        current = self.release("20260806T010101Z", successful=False)
        self.activate(current)

        pruned = PRUNER.record_and_prune(
            base=self.base,
            stamp=current.name,
            git_sha="1234567",
            keep=3,
            deployed_by="release-test",
        )

        self.assertEqual(pruned, [oldest_good.name])
        self.assertFalse(oldest_good.exists())
        self.assertTrue(second_good.exists())
        self.assertTrue(previous_good.exists())
        self.assertTrue(current.exists())
        # These would have occupied both old lexical slots and deleted every
        # known-good rollback in the historical directory-only algorithm.
        self.assertTrue(failed_one.exists())
        self.assertTrue(failed_two.exists())
        current_marker = current / PRUNER.SUCCESS_MARKER
        self.assertTrue(current_marker.is_file())
        marker_metadata = current_marker.lstat()
        self.assertEqual(marker_metadata.st_uid, os.geteuid())
        self.assertEqual(marker_metadata.st_gid, os.getegid())
        self.assertEqual(stat.S_IMODE(marker_metadata.st_mode), 0o444)
        self.assertEqual(
            (self.releases / PRUNER.DEPLOY_LOG).read_text(encoding="utf-8"),
            f"{current.name}\t1234567\trelease-test\n",
        )

    def test_exact_current_is_required_before_marker_log_or_prune(self) -> None:
        known_good = self.release("20260801T010101Z", successful=True)
        candidate = self.release("20260802T010101Z", successful=False)
        self.activate(known_good)

        with self.assertRaisesRegex(PRUNER.ReleasePruneError, "current points to"):
            PRUNER.record_and_prune(
                base=self.base,
                stamp=candidate.name,
                git_sha="1234567",
                keep=1,
                deployed_by="release-test",
            )

        self.assertTrue(known_good.exists())
        self.assertTrue(candidate.exists())
        self.assertFalse((candidate / PRUNER.SUCCESS_MARKER).exists())
        self.assertFalse((self.releases / PRUNER.DEPLOY_LOG).exists())

    def test_legacy_unmarked_previous_current_is_preserved(self) -> None:
        legacy_known_good = self.release("20260801T010101Z", successful=False)
        marked_history = self.release("20260802T010101Z", successful=True)
        current = self.release("20260803T010101Z", successful=False)
        self.activate(current)

        PRUNER.record_and_prune(
            base=self.base,
            stamp=current.name,
            git_sha="1234567",
            keep=2,
            deployed_by="release-test",
        )

        self.assertTrue(legacy_known_good.exists())
        self.assertTrue(marked_history.exists())
        self.assertTrue(current.exists())

    def test_invalid_release_name_with_forged_marker_never_consumes_history(self) -> None:
        oldest_good = self.release("20260801T010101Z", successful=True)
        previous_good = self.release("20260802T010101Z", successful=True)
        forged = self.release("zzzz-not-a-release", successful=True)
        current = self.release("20260803T010101Z", successful=False)
        self.activate(current)

        pruned = PRUNER.record_and_prune(
            base=self.base,
            stamp=current.name,
            git_sha="1234567",
            keep=2,
            deployed_by="release-test",
        )

        self.assertEqual(pruned, [oldest_good.name])
        self.assertFalse(oldest_good.exists())
        self.assertTrue(previous_good.exists())
        self.assertTrue(forged.exists())
        self.assertIsNone(PRUNER._read_success_marker(forged))

    def test_untrusted_marker_owner_or_write_permissions_are_ignored(self) -> None:
        release = self.release("20260801T010101Z", successful=True)
        marker = release / PRUNER.SUCCESS_MARKER

        self.assertIsNotNone(PRUNER._read_success_marker(release))
        self.assertIsNone(
            PRUNER._read_success_marker(
                release,
                expected_uid=os.geteuid() + 1,
                expected_gid=os.getegid(),
            )
        )

        marker.chmod(0o464)
        self.assertIsNone(PRUNER._read_success_marker(release))

    def test_writable_marker_never_displaces_verified_rollback_history(self) -> None:
        oldest_good = self.release("20260801T010101Z", successful=True)
        previous_good = self.release("20260802T010101Z", successful=True)
        untrusted = self.release("20260803T010101Z", successful=True)
        (untrusted / PRUNER.SUCCESS_MARKER).chmod(0o464)
        current = self.release("20260804T010101Z", successful=False)
        self.activate(current)

        pruned = PRUNER.record_and_prune(
            base=self.base,
            stamp=current.name,
            git_sha="1234567",
            keep=2,
            deployed_by="release-test",
        )

        self.assertEqual(pruned, [oldest_good.name])
        self.assertFalse(oldest_good.exists())
        self.assertTrue(previous_good.exists())
        self.assertTrue(untrusted.exists())


if __name__ == "__main__":
    unittest.main()
