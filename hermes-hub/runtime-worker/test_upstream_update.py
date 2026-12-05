"""Pure-logic tests for deploy/hermes-upstream-update.

The script's docker/systemd/git paths need a droplet; these cover the parts that
decide *what* happens — env rewriting, deployment discovery, health verdicts —
because those are the ones that would quietly roll the wrong thing or fail to
roll back.
"""

import importlib.util
import json
import os
import re
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock


SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "deploy" / "hermes-upstream-update"
SPEC = importlib.util.spec_from_loader(
    "hermes_upstream_update_test",
    importlib.machinery.SourceFileLoader("hermes_upstream_update_test", str(SCRIPT)),
)
UPDATER = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(UPDATER)
REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]


class EnvRewriteTests(unittest.TestCase):
    def rewrite(self, body: str, tag: str) -> tuple[str, str]:
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "personal-deployment.env")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(body)
            with mock.patch.object(UPDATER.shutil, "chown"):
                previous = UPDATER.set_env_image(path, tag)
            with open(path, encoding="utf-8") as handle:
                return previous, handle.read()

    def test_returns_the_previous_tag_for_rollback(self) -> None:
        # The whole rollback path depends on this value being right.
        previous, _ = self.rewrite("HERMES_IMAGE=hermes-agent:1be70d6\n", "hermes-agent:abc1234")
        self.assertEqual(previous, "hermes-agent:1be70d6")

    def test_only_the_image_line_changes(self) -> None:
        body = (
            "PERSONAL_PROJECT=hermes-personal-u-x\n"
            "EMPLOYEE_SLUG=u-x\n"
            "HERMES_IMAGE=hermes-agent:1be70d6\n"
            "PERSONAL_RUNTIME_ID=5ca1ab1e-0000-4000-8000-000000000658\n"
            "PERSONAL_PORT=9200\n"
        )
        _, updated = self.rewrite(body, "hermes-agent:abc1234")
        self.assertIn("HERMES_IMAGE=hermes-agent:abc1234\n", updated)
        self.assertIn("PERSONAL_PORT=9200\n", updated)
        self.assertIn("PERSONAL_RUNTIME_ID=5ca1ab1e-0000-4000-8000-000000000658\n", updated)
        self.assertNotIn("1be70d6", updated)

    def test_a_missing_image_line_is_appended(self) -> None:
        previous, updated = self.rewrite("PERSONAL_PORT=9200\n", "hermes-agent:abc1234")
        self.assertEqual(previous, "")
        self.assertIn("HERMES_IMAGE=hermes-agent:abc1234\n", updated)

    def test_a_blank_image_line_is_replaced_not_duplicated(self) -> None:
        previous, updated = self.rewrite("HERMES_IMAGE=\n", "hermes-agent:abc1234")
        self.assertEqual(previous, "")
        self.assertEqual(updated, "HERMES_IMAGE=hermes-agent:abc1234\n")

    def test_similar_keys_are_not_clobbered(self) -> None:
        _, updated = self.rewrite(
            "HERMES_IMAGE_NOTE=keep me\nHERMES_IMAGE=hermes-agent:1be70d6\n", "hermes-agent:abc1234",
        )
        self.assertIn("HERMES_IMAGE_NOTE=keep me\n", updated)


class DiscoveryTests(unittest.TestCase):
    def test_current_image_reads_the_converged_manifest_not_stale_env(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            manifest = os.path.join(directory, "current.json")
            digest = "a" * 64
            with open(manifest, "w", encoding="utf-8") as handle:
                json.dump({
                    "schema": 1,
                    "image": f"hermes-agent:1be70d6-h{digest[:12]}",
                    "upstream_sha": "1be70d63548845eb8918c08ed698cda0674cf9a7",
                    "patch_digest": digest,
                }, handle)
            with mock.patch.object(UPDATER, "CURRENT_IMAGE_MANIFEST", manifest), \
                 mock.patch.object(UPDATER, "fleet_inventory", return_value={"p": {"hermes-agent:stale"}}):
                self.assertEqual(
                    UPDATER.current_image(),
                    f"hermes-agent:1be70d6-h{digest[:12]}",
                )

    def test_pre_manifest_bootstrap_requires_one_live_image(self) -> None:
        with mock.patch.object(UPDATER, "read_current_manifest", return_value=None), \
             mock.patch.object(UPDATER, "fleet_inventory", return_value={
                 "pilot": {"hermes-agent:1be70d6"},
                 "personal": {"hermes-agent:1be70d6"},
             }):
            self.assertEqual(UPDATER.current_image(), "hermes-agent:1be70d6")
        with mock.patch.object(UPDATER, "read_current_manifest", return_value=None), \
             mock.patch.object(UPDATER, "fleet_inventory", return_value={
                 "pilot": {"hermes-agent:1be70d6"},
                 "personal": {"hermes-agent:abc1234"},
             }):
            self.assertEqual(UPDATER.current_image(), "")

    def test_deployments_without_a_project_are_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            for name, body in (("good", "PERSONAL_PROJECT=p1\n"), ("half-written", "EMPLOYEE_SLUG=u-x\n")):
                os.makedirs(os.path.join(directory, name))
                with open(os.path.join(directory, name, "personal-deployment.env"), "w", encoding="utf-8") as handle:
                    handle.write(body)
            with mock.patch.object(UPDATER, "DEPLOYMENTS", directory), \
                 mock.patch.object(UPDATER, "containers_for_project", side_effect=lambda project: ["x"] if project == "p1" else []):
                self.assertEqual([item["project"] for item in UPDATER.personal_deployments()], ["p1"])

    def test_deployments_without_containers_are_skipped(self) -> None:
        """A retired deployment dir (env file, no containers) must not appear
        in roll targets or corrupt the pinned image (2026-08-09 u-54a59)."""
        with tempfile.TemporaryDirectory() as directory:
            os.makedirs(os.path.join(directory, "dead"))
            with open(os.path.join(directory, "dead", "personal-deployment.env"), "w", encoding="utf-8") as handle:
                handle.write("PERSONAL_PROJECT=hermes-personal-dead\n")
            with mock.patch.object(UPDATER, "DEPLOYMENTS", directory), \
                 mock.patch.object(UPDATER, "containers_for_project", return_value=[]):
                self.assertEqual(UPDATER.personal_deployments(), [])

    def test_load_env_ignores_comments_and_strips_quotes(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "env")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write('# a comment\nA="quoted"\nB=plain\nnot-a-pair\n')
            self.assertEqual(UPDATER.load_env(path), {"A": "quoted", "B": "plain"})


class HealthGateTests(unittest.TestCase):
    def test_healthy_containers_pass(self) -> None:
        with mock.patch.object(UPDATER, "health_of", return_value="healthy"):
            ok, _ = UPDATER.wait_healthy(["hermes-personal-x-personal-1"], timeout=5)
        self.assertTrue(ok)

    def test_an_exited_container_fails_fast(self) -> None:
        # Must not burn the whole timeout: a dead container is a failed roll, and
        # the rollback should start immediately.
        with mock.patch.object(UPDATER, "health_of", return_value="exited"):
            ok, _ = UPDATER.wait_healthy(["hermes-personal-x-personal-1"], timeout=120)
        self.assertFalse(ok)

    def test_no_containers_is_not_healthy(self) -> None:
        # `all([])` is True — without a guard an empty list would report a
        # successful roll of nothing at all.
        ok, detail = UPDATER.wait_healthy([], timeout=5)
        self.assertFalse(ok)
        self.assertEqual(detail, "no containers")


class ReleaseTrackingTests(unittest.TestCase):
    def test_release_tags_sort_by_date_not_by_string(self) -> None:
        self.assertEqual(UPDATER.release_tag_key("v2026.8.31"), (2026, 8, 31, 0))
        self.assertEqual(UPDATER.release_tag_key("v2026.8.16.2"), (2026, 8, 16, 2))
        self.assertIsNone(UPDATER.release_tag_key("v0.21.0"))
        self.assertIsNone(UPDATER.release_tag_key("main"))
        listing = "\n".join([
            "aaaa\trefs/tags/v2026.8.13",
            "bbbb\trefs/tags/v2026.8.3",
            "cccc\trefs/tags/v2026.8.16.2",
            "dddd\trefs/tags/v2026.8.16",
            "eeee\trefs/tags/v2026.8.31",
            "ffff\trefs/tags/v0.21.0",
        ])
        with mock.patch.object(UPDATER, "git", return_value=listing):
            self.assertEqual(UPDATER.latest_release_tag(), "v2026.8.31")
        with mock.patch.object(UPDATER, "git", return_value="ffff\trefs/tags/v0.21.0"):
            with self.assertRaises(RuntimeError):
                UPDATER.latest_release_tag()

    def test_ref_resolves_a_tag_to_a_full_sha_and_rejects_option_smuggling(self) -> None:
        calls: list[list[str]] = []
        sha = "1be70d63548845eb8918c08ed698cda0674cf9a7"

        def fake_git(args, **_kwargs):
            calls.append(list(args))
            return sha if args[0] == "rev-parse" else ""

        with mock.patch.object(UPDATER, "git", side_effect=fake_git):
            self.assertEqual(UPDATER.resolve_ref("v2026.8.31"), sha)
        self.assertEqual(calls[0][:3], ["fetch", "--quiet", "--depth"])
        self.assertIn("refs/tags/v2026.8.31:refs/tags/v2026.8.31", calls[0])
        for hostile in ("--upload-pack=evil", "main; rm -rf /", "../x", "a..b", ""):
            with self.subTest(value=hostile), self.assertRaises(RuntimeError):
                UPDATER.resolve_ref(hostile)

    def test_release_track_targets_the_newest_tag_when_nothing_is_requested(self) -> None:
        sha = "e" * 40
        with mock.patch.object(UPDATER, "UPSTREAM_TRACK", "release"), \
             mock.patch.object(UPDATER, "latest_release_tag", return_value="v2026.8.31"), \
             mock.patch.object(UPDATER, "resolve_ref", return_value=sha) as resolve, \
             mock.patch.object(UPDATER, "current_image", return_value=""), \
             mock.patch.object(UPDATER, "git") as git:
            target, behind, exact = UPDATER.resolve_target(None)
        self.assertEqual((target, behind, exact), (sha, 0, True))
        resolve.assert_called_once_with("v2026.8.31")
        git.assert_not_called()

    def test_main_track_still_follows_origin_main(self) -> None:
        sha = "f" * 40
        with mock.patch.object(UPDATER, "UPSTREAM_TRACK", "main"), \
             mock.patch.object(UPDATER, "current_image", return_value=""), \
             mock.patch.object(UPDATER, "git", return_value=sha) as git:
            target, _behind, _exact = UPDATER.resolve_target(None)
        self.assertEqual(target, sha)
        self.assertEqual(git.call_args_list[0].args[0], ["fetch", "--quiet", "origin", "main"])


class PatchHeaderTests(unittest.TestCase):
    def test_upstream_ref_header_is_read_and_optional(self) -> None:
        self.assertEqual(UPDATER.patch_upstream_ref("Upstream-Ref: v2026.8.31\n\ndiff --git a/x b/x\n"), "v2026.8.31")
        self.assertIsNone(UPDATER.patch_upstream_ref("diff --git a/x b/x\n"))

    def test_shipped_patch_declares_its_upstream_and_keeps_the_single_file_rule(self) -> None:
        patch = (pathlib.Path(__file__).with_name("patches") / "hermes-agent-api-server-session-chat-v1.patch").read_text(encoding="utf-8")
        self.assertRegex(UPDATER.patch_upstream_ref(patch) or "", r"^v\d{4}\.\d{1,2}\.\d{1,2}")
        headers = re.findall(r"^diff --git a/(\S+) b/(\S+)$", patch, flags=re.MULTILINE)
        self.assertEqual(headers, [("gateway/platforms/api_server.py", "gateway/platforms/api_server.py")])


class SafetyTests(unittest.TestCase):
    def test_only_hex_shas_are_accepted(self) -> None:
        self.assertTrue(UPDATER.SHA.fullmatch("1be70d63548845eb8918c08ed698cda0674cf9a7"))
        self.assertTrue(UPDATER.SHA.fullmatch("1be70d6"))
        for hostile in ("main; rm -rf /", "../../etc", "1be70d6 --build-arg", "", "zzzzzzz"):
            with self.subTest(value=hostile):
                self.assertIsNone(UPDATER.SHA.fullmatch(hostile))

    def test_slack_failures_never_propagate(self) -> None:
        # A notification must not be able to fail an update, or a Slack outage
        # would look like a broken rollout.
        with mock.patch.object(UPDATER, "load_env", return_value={
            "MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test", "OPS_SLACK_CHANNEL_ID": "C0",
        }), mock.patch.object(UPDATER.urllib.request, "urlopen", side_effect=OSError("network down")):
            UPDATER.post_slack("anything")


class UpdateLockTests(unittest.TestCase):
    def run_while_locked(self, *arguments: str) -> tuple[int, mock.Mock, mock.Mock]:
        with tempfile.TemporaryDirectory() as directory:
            lock_path = os.path.join(directory, "updater.lock")
            with open(lock_path, "a+", encoding="utf-8") as holder:
                # Exercise the real advisory-lock behavior. Only the rollout/check
                # bodies are mocked so a contention test can never touch Docker.
                UPDATER.fcntl.flock(
                    holder,
                    UPDATER.fcntl.LOCK_EX | UPDATER.fcntl.LOCK_NB,
                )
                with mock.patch.object(UPDATER, "LOCK_PATH", lock_path), \
                     mock.patch.object(UPDATER.os, "geteuid", return_value=0), \
                     mock.patch.object(UPDATER.sys, "argv", [str(SCRIPT), *arguments]), \
                     mock.patch.object(UPDATER, "do_install") as install, \
                     mock.patch.object(UPDATER, "do_check") as check:
                    status = UPDATER.main()
            return status, install, check

    def test_lock_contention_fails_install_closed_with_tempfail(self) -> None:
        status, install, check = self.run_while_locked("--install")

        self.assertEqual(status, UPDATER.LOCK_BUSY_EXIT)
        self.assertEqual(status, 75)
        install.assert_not_called()
        check.assert_not_called()

    def test_lock_contention_does_not_claim_check_completed(self) -> None:
        status, install, check = self.run_while_locked("--check")

        self.assertEqual(status, UPDATER.LOCK_BUSY_EXIT)
        install.assert_not_called()
        check.assert_not_called()


class PatchIdentityTests(unittest.TestCase):
    def test_image_identity_separates_upstream_and_patch(self) -> None:
        self.assertEqual(
            UPDATER.image_identity("hermes-agent:1be70d6-h0123456789ab"),
            ("1be70d6", "0123456789ab"),
        )
        self.assertEqual(
            UPDATER.image_identity("hermes-agent:1be70d6"),
            ("1be70d6", None),
        )
        self.assertIsNone(UPDATER.image_identity("hermes-agent:main-h0123456789ab"))

    def test_patch_set_digest_covers_both_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            api = pathlib.Path(directory) / "api.patch"
            browser = pathlib.Path(directory) / "browser.patch"
            api.write_text("diff --git a/gateway/platforms/api_server.py b/gateway/platforms/api_server.py\n")
            browser.write_text("diff --git a/tools/mcp_tool.py b/tools/mcp_tool.py\ndiff --git a/tools/browser_multimodal.py b/tools/browser_multimodal.py\n")
            api.chmod(0o444)
            browser.chmod(0o444)
            with mock.patch.object(UPDATER, "PATCH_PATH", str(api)), \
                 mock.patch.object(UPDATER, "BROWSER_PATCH_PATH", str(browser)):
                paths, first = UPDATER.runtime_patch()
                self.assertEqual(paths, (str(api), str(browser)))
                self.assertEqual(first, UPDATER.runtime_patch()[1])
                browser.chmod(0o644)
                browser.write_text(browser.read_text() + "browser change\n")
                browser.chmod(0o444)
                second = UPDATER.runtime_patch()[1]
                self.assertNotEqual(first, second)
                api.chmod(0o644)
                api.write_text(api.read_text() + "api change\n")
                api.chmod(0o444)
                self.assertNotEqual(second, UPDATER.runtime_patch()[1])

    def test_second_patch_rejects_missing_empty_writable_symlink_and_escaped_files(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            api = pathlib.Path(directory) / "api.patch"
            browser = pathlib.Path(directory) / "browser.patch"
            api.write_text("diff --git a/gateway/platforms/api_server.py b/gateway/platforms/api_server.py\n")
            api.chmod(0o444)
            with mock.patch.object(UPDATER, "PATCH_PATH", str(api)), \
                 mock.patch.object(UPDATER, "BROWSER_PATCH_PATH", str(browser)):
                for case in ("missing", "empty", "writable", "symlink", "escape", "wrong_seam", "symlink_mode"):
                    with self.subTest(case=case):
                        if browser.exists() or browser.is_symlink():
                            browser.unlink()
                        if case == "symlink":
                            browser.symlink_to(api)
                        elif case != "missing":
                            text = "diff --git a/tools/mcp_tool.py b/tools/mcp_tool.py\ndiff --git a/tools/browser_multimodal.py b/tools/browser_multimodal.py\n"
                            if case == "empty":
                                text = ""
                            elif case == "escape":
                                text += "diff --git a/../escape.py b/../escape.py\n"
                            elif case == "wrong_seam":
                                text = api.read_text()
                            elif case == "symlink_mode":
                                text += "new file mode 120000\n"
                            browser.write_text(text)
                            browser.chmod(0o666 if case == "writable" else 0o444)
                        with self.assertRaises(RuntimeError):
                            UPDATER.runtime_patch()

    def test_missing_or_multifile_patch_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            missing = os.path.join(directory, "missing.patch")
            with mock.patch.object(UPDATER, "PATCH_PATH", missing):
                with self.assertRaises(RuntimeError):
                    UPDATER.runtime_patch()

            hostile = os.path.join(directory, "hostile.patch")
            with open(hostile, "w", encoding="utf-8") as handle:
                handle.write(
                    "diff --git a/gateway/platforms/api_server.py b/gateway/platforms/api_server.py\n"
                    "diff --git a/plugins/platforms/slack/adapter.py b/plugins/platforms/slack/adapter.py\n"
                )
            with mock.patch.object(UPDATER, "PATCH_PATH", hostile):
                os.chmod(hostile, 0o444)
                with self.assertRaises(RuntimeError):
                    UPDATER.runtime_patch()

    def test_candidate_aborts_before_docker_when_patch_check_fails(self) -> None:
        calls: list[list[str]] = []

        def fake_run(command, **_kwargs):
            calls.append(command)
            if command[-2:] and "--check" in command:
                raise RuntimeError("patch rejected")
            return mock.Mock(returncode=0, stdout="", stderr="")

        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(UPDATER.tempfile, "mkdtemp", return_value=directory), \
             mock.patch.object(UPDATER, "git", return_value=""), \
             mock.patch.object(UPDATER, "runtime_patch", return_value=(("/trusted.patch", "/browser.patch"), "d" * 64)), \
             mock.patch.object(UPDATER, "run", side_effect=fake_run), \
             mock.patch.object(UPDATER, "as_runtime_user") as docker:
            with self.assertRaisesRegex(RuntimeError, "patch rejected"):
                UPDATER.build_candidate("1be70d6", "hermes-agent:1be70d6-hdddddddddddd", "d" * 64)
        docker.assert_not_called()

    def test_candidate_rejects_any_applied_file_outside_api_server(self) -> None:
        def fake_run(command, **_kwargs):
            if "diff" in command and "--name-only" in command:
                return mock.Mock(
                    returncode=0,
                    stdout=(
                        "gateway/platforms/api_server.py\n"
                        "plugins/platforms/slack/adapter.py\n"
                    ),
                    stderr="",
                )
            return mock.Mock(returncode=0, stdout="", stderr="")

        with tempfile.TemporaryDirectory() as parent:
            worktree = os.path.join(parent, "candidate")
            os.mkdir(worktree)
            with mock.patch.object(UPDATER.tempfile, "mkdtemp", return_value=worktree), \
                 mock.patch.object(UPDATER, "git", return_value=""), \
                 mock.patch.object(UPDATER, "runtime_patch", return_value=(("/trusted.patch", "/browser.patch"), "d" * 64)), \
                 mock.patch.object(UPDATER, "run", side_effect=fake_run), \
                 mock.patch.object(UPDATER, "as_runtime_user") as docker:
                with self.assertRaisesRegex(RuntimeError, "escaped the allowed"):
                    UPDATER.build_candidate(
                        "1be70d6",
                        "hermes-agent:1be70d6-hdddddddddddd",
                        "d" * 64,
                    )
            docker.assert_not_called()

    def test_candidate_checks_and_applies_both_patches_in_order_including_untracked(self) -> None:
        calls = []

        def fake_run(command, **_kwargs):
            calls.append(command)
            output = ""
            if "diff" in command:
                output = "gateway/platforms/api_server.py\ntools/mcp_tool.py\n"
            if "ls-files" in command:
                self.assertNotIn("--exclude-standard", command)
                output = "tools/browser_multimodal.py\n"
            return mock.Mock(returncode=0, stdout=output, stderr="")

        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(UPDATER.tempfile, "mkdtemp", return_value=directory), \
             mock.patch.object(UPDATER, "git", return_value=""), \
             mock.patch.object(UPDATER, "runtime_patch", return_value=(("/api.patch", "/browser.patch"), "d" * 64)), \
             mock.patch.object(UPDATER, "run", side_effect=fake_run), \
             mock.patch.object(UPDATER.shutil, "chown"), \
             mock.patch.object(UPDATER, "as_runtime_user") as docker:
            UPDATER.build_candidate("1be70d6", "hermes-agent:1be70d6-hdddddddddddd", "d" * 64)
        self.assertEqual([c[c.index("apply") + 1:] for c in calls if "apply" in c], [
            ["--check", "/api.patch"], ["/api.patch"], ["--check", "/browser.patch"], ["/browser.patch"],
        ])
        docker.assert_called_once()

    def test_candidate_rejects_second_check_failure_untracked_escape_and_digest_race(self) -> None:
        for failure in ("second_check", "untracked_escape", "digest_race"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory:
                def fake_run(command, **_kwargs):
                    if failure == "second_check" and command[-2:] == ["--check", "/browser.patch"]:
                        raise RuntimeError("browser patch rejected")
                    output = ""
                    if "diff" in command:
                        output = "gateway/platforms/api_server.py\ntools/mcp_tool.py\n"
                    if "ls-files" in command:
                        output = "tools/browser_multimodal.py\n"
                        if failure == "untracked_escape":
                            output += "ignored-escape.py\n"
                    return mock.Mock(returncode=0, stdout=output, stderr="")

                initial = (("/api.patch", "/browser.patch"), "d" * 64)
                after = (initial[0], "e" * 64 if failure == "digest_race" else initial[1])
                with mock.patch.object(UPDATER.tempfile, "mkdtemp", return_value=directory), \
                     mock.patch.object(UPDATER, "git", return_value=""), \
                     mock.patch.object(UPDATER, "runtime_patch", side_effect=[initial, after]), \
                     mock.patch.object(UPDATER, "run", side_effect=fake_run), \
                     mock.patch.object(UPDATER, "as_runtime_user") as docker:
                    with self.assertRaises(RuntimeError):
                        UPDATER.build_candidate("1be70d6", "candidate", "d" * 64)
                docker.assert_not_called()

    def test_candidate_applies_real_patch_set_to_local_git_fixture(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            upstream = root / "upstream"
            upstream.mkdir()
            for relative in ("gateway/platforms/api_server.py", "tools/mcp_tool.py"):
                file = upstream / relative
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("old = True\n")
            def git_fixture(*args):
                return subprocess.run(["git", "-C", str(upstream), *args], check=True, capture_output=True, text=True)
            git_fixture("init", "-q")
            git_fixture("add", ".")
            git_fixture("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture")
            sha = git_fixture("rev-parse", "HEAD").stdout.strip()
            def edit_patch(relative):
                return f"diff --git a/{relative} b/{relative}\n--- a/{relative}\n+++ b/{relative}\n@@ -1 +1 @@\n-old = True\n+new = True\n"
            api = root / "api.patch"
            browser = root / "browser.patch"
            api.write_text(edit_patch("gateway/platforms/api_server.py"))
            browser.write_text(edit_patch("tools/mcp_tool.py") + "diff --git a/tools/browser_multimodal.py b/tools/browser_multimodal.py\nnew file mode 100644\n--- /dev/null\n+++ b/tools/browser_multimodal.py\n@@ -0,0 +1 @@\n+bridge = True\n")
            api.chmod(0o444)
            browser.chmod(0o444)
            real_run, real_git = UPDATER.run, UPDATER.git
            def run_local(command, **kwargs):
                if command[0] == "chown":
                    return mock.Mock(returncode=0, stdout="", stderr="")
                return real_run(command, **kwargs)
            def inspect_build(command, **_kwargs):
                candidate = pathlib.Path(command[-1])
                self.assertEqual((candidate / "tools/browser_multimodal.py").read_text(), "bridge = True\n")
                self.assertEqual((candidate / "gateway/platforms/api_server.py").read_text(), "new = True\n")
                self.assertEqual((candidate / "tools/mcp_tool.py").read_text(), "new = True\n")
            with mock.patch.object(UPDATER, "PATCH_PATH", str(api)), \
                 mock.patch.object(UPDATER, "BROWSER_PATCH_PATH", str(browser)), \
                 mock.patch.object(UPDATER, "git", side_effect=lambda args, **kwargs: real_git(args, cwd=str(upstream), **kwargs)), \
                 mock.patch.object(UPDATER, "run", side_effect=run_local), \
                 mock.patch.object(UPDATER.shutil, "chown"), \
                 mock.patch.object(UPDATER, "as_runtime_user", side_effect=inspect_build) as docker:
                _, digest = UPDATER.runtime_patch()
                UPDATER.build_candidate(sha, "fixture-only", digest)
            docker.assert_called_once()
            self.assertEqual(git_fixture("status", "--porcelain").stdout, "")


class ManifestAndFleetTests(unittest.TestCase):
    def test_manifest_round_trip_is_consistent(self) -> None:
        digest = "b" * 64
        sha = "1be70d63548845eb8918c08ed698cda0674cf9a7"
        tag = f"hermes-agent:{sha[:7]}-h{digest[:12]}"
        with tempfile.TemporaryDirectory() as directory, \
             mock.patch.object(UPDATER, "CURRENT_IMAGE_MANIFEST", os.path.join(directory, "state", "current.json")), \
             mock.patch.object(UPDATER.shutil, "chown"):
            UPDATER.write_current_manifest(tag, sha, digest)
            self.assertEqual(UPDATER.read_current_manifest(), {
                "image": tag,
                "upstream_sha": sha,
                "patch_digest": digest,
            })

    def test_mixed_fleet_is_not_converged(self) -> None:
        tag = "hermes-agent:1be70d6-haaaaaaaaaaaa"
        ok, detail = UPDATER.fleet_is_converged(
            tag,
            expected_projects={"pilot", "personal"},
            inventory={
                "pilot": {tag},
                "personal": {tag, "hermes-agent:1be70d6-hbbbbbbbbbbbb"},
            },
        )
        self.assertFalse(ok)
        self.assertIn("mixed fleet", detail)

    def test_pilot_sidecar_images_do_not_poison_primary_runtime_rollback(self) -> None:
        images = {
            "company": "hermes-agent:c3459b32",
            "gateway": "hermes-agent:1be70d6",
            "broker": "hermes-agent:1be70d6",
        }
        services = {
            "company": "marlon-company",
            "gateway": "model-gateway",
            "broker": "codex-auth-broker",
        }
        with mock.patch.object(
            UPDATER,
            "containers_for_project",
            return_value=list(images),
        ), mock.patch.object(
            UPDATER,
            "container_compose_service",
            side_effect=services.__getitem__,
        ), mock.patch.object(
            UPDATER,
            "container_image",
            side_effect=images.__getitem__,
        ):
            self.assertEqual(
                UPDATER.project_rollback_image("hermes-pilot"),
                "hermes-agent:c3459b32",
            )

    def test_primary_runtime_missing_fails_closed(self) -> None:
        with mock.patch.object(
            UPDATER,
            "containers_for_project",
            return_value=["gateway"],
        ), mock.patch.object(
            UPDATER,
            "container_compose_service",
            return_value="model-gateway",
        ):
            with self.assertRaisesRegex(RuntimeError, "no unambiguous live rollback"):
                UPDATER.project_rollback_image("hermes-pilot")

    def test_compose_roll_targets_only_the_primary_service(self) -> None:
        with mock.patch.object(UPDATER, "as_runtime_user") as run:
            UPDATER.compose_up(
                env_path="/runtime/.env",
                compose_file="/runtime/compose.yaml",
                cwd="/runtime",
                services=("marlon-company",),
            )
        self.assertEqual(
            run.call_args.args[0],
            [
                "docker", "compose", "--env-file", "/runtime/.env",
                "-f", "/runtime/compose.yaml", "up", "-d", "marlon-company",
            ],
        )
        self.assertEqual(run.call_args.kwargs["cwd"], "/runtime")

    def test_compose_roll_rejects_an_empty_service_cohort(self) -> None:
        with mock.patch.object(UPDATER, "as_runtime_user") as run:
            with self.assertRaisesRegex(RuntimeError, "explicit services"):
                UPDATER.compose_up(
                    env_path="/runtime/.env",
                    compose_file="/runtime/compose.yaml",
                    cwd="/runtime",
                    services=(),
                )
        run.assert_not_called()

    def test_canary_roll_and_health_are_scoped_to_the_primary_runtime(self) -> None:
        old = "hermes-agent:c3459b32"
        candidate = "hermes-agent:c3459b32-haaaaaaaaaaaa"
        with tempfile.TemporaryDirectory() as directory:
            env_path = os.path.join(directory, ".env")
            with open(env_path, "w", encoding="utf-8") as handle:
                handle.write(f"HERMES_IMAGE={old}\n")
            with mock.patch.object(UPDATER, "RUNTIME_ROOT", directory), \
                 mock.patch.object(UPDATER, "project_managed_images", return_value={old}), \
                 mock.patch.object(
                     UPDATER,
                     "primary_runtime_containers",
                     return_value=["hermes-marlon-company"],
                 ), \
                 mock.patch.object(UPDATER, "compose_up") as compose, \
                 mock.patch.object(UPDATER, "wait_healthy", return_value=(True, "healthy")) as health, \
                 mock.patch.object(UPDATER.shutil, "chown"):
                ok, _detail, previous = UPDATER.roll_pilot(candidate, dry_run=False)
        self.assertTrue(ok)
        self.assertEqual(previous, old)
        self.assertEqual(compose.call_args.kwargs["services"], ("marlon-company",))
        health.assert_called_once_with(["hermes-marlon-company"])

    def test_pre_manifest_mixed_fleet_uses_explicit_bootstrap_pin(self) -> None:
        with mock.patch.object(UPDATER, "read_current_manifest", return_value=None), \
             mock.patch.object(UPDATER, "fleet_image_tags", return_value={
                 "hermes-agent:1be70d6",
                 "hermes-agent:abc1234-h0123456789ab",
             }):
            self.assertEqual(
                UPDATER.current_upstream_sha(),
                UPDATER.BOOTSTRAP_UPSTREAM_SHA,
            )

    def test_canary_rollback_uses_live_image_when_env_was_unpinned(self) -> None:
        old = "hermes-agent:1be70d6"
        candidate = "hermes-agent:1be70d6-haaaaaaaaaaaa"
        with tempfile.TemporaryDirectory() as directory:
            env_path = os.path.join(directory, ".env")
            with open(env_path, "w", encoding="utf-8") as handle:
                handle.write("HERMES_API_SERVER_MODEL_NAME=test\n")
            with mock.patch.object(UPDATER, "RUNTIME_ROOT", directory), \
                 mock.patch.object(UPDATER, "project_managed_images", return_value={old}), \
                 mock.patch.object(UPDATER, "containers_for_project", return_value=["pilot"]), \
                 mock.patch.object(UPDATER, "container_compose_service", return_value="marlon-company"), \
                 mock.patch.object(UPDATER, "compose_up", side_effect=[RuntimeError("bad canary"), None]), \
                 mock.patch.object(UPDATER, "wait_healthy", return_value=(True, "healthy")) as health, \
                 mock.patch.object(UPDATER.shutil, "chown"):
                ok, detail, previous = UPDATER.roll_pilot(candidate, dry_run=False)
            self.assertFalse(ok)
            self.assertIn("rolled back", detail)
            self.assertEqual(previous, old)
            self.assertEqual(UPDATER.load_env(env_path)["HERMES_IMAGE"], old)
            health.assert_called_once_with(["pilot"])

    def test_canary_does_not_claim_an_unhealthy_rollback(self) -> None:
        old = "hermes-agent:1be70d6"
        candidate = "hermes-agent:1be70d6-haaaaaaaaaaaa"
        with tempfile.TemporaryDirectory() as directory:
            env_path = os.path.join(directory, ".env")
            with open(env_path, "w", encoding="utf-8") as handle:
                handle.write(f"HERMES_IMAGE={old}\n")
            with mock.patch.object(UPDATER, "RUNTIME_ROOT", directory), \
                 mock.patch.object(UPDATER, "project_managed_images", return_value={old}), \
                 mock.patch.object(UPDATER, "containers_for_project", return_value=["pilot"]), \
                 mock.patch.object(UPDATER, "container_compose_service", return_value="marlon-company"), \
                 mock.patch.object(UPDATER, "compose_up", side_effect=[RuntimeError("bad canary"), None]), \
                 mock.patch.object(UPDATER, "wait_healthy", return_value=(False, "still dead")) as health, \
                 mock.patch.object(UPDATER.shutil, "chown"):
                ok, detail, previous = UPDATER.roll_pilot(candidate, dry_run=False)
            self.assertFalse(ok)
            self.assertIn("rollback", detail)
            self.assertIn("unhealthy", detail)
            self.assertEqual(previous, old)
            self.assertEqual(UPDATER.load_env(env_path)["HERMES_IMAGE"], old)
            health.assert_called_once_with(["pilot"])

    def test_mixed_project_refuses_roll_before_env_mutation(self) -> None:
        old = "hermes-agent:1be70d6"
        other = "hermes-agent:abc1234"
        candidate = "hermes-agent:1be70d6-haaaaaaaaaaaa"
        with tempfile.TemporaryDirectory() as directory:
            env_path = os.path.join(directory, "personal-deployment.env")
            with open(env_path, "w", encoding="utf-8") as handle:
                handle.write(f"HERMES_IMAGE={old}\n")
            deployment = {
                "project": "hermes-personal-mixed",
                "env_path": env_path,
                "slug": "mixed",
            }
            with mock.patch.object(
                UPDATER,
                "project_managed_images",
                return_value={old, other},
            ), mock.patch.object(UPDATER, "compose_up") as compose:
                with self.assertRaisesRegex(RuntimeError, "no unambiguous live rollback"):
                    UPDATER.roll_personal(deployment, candidate, dry_run=False)
            compose.assert_not_called()
            self.assertEqual(UPDATER.load_env(env_path)["HERMES_IMAGE"], old)

    def test_soak_rollback_uses_canary_live_image_without_manifest(self) -> None:
        sha = "1be70d63548845eb8918c08ed698cda0674cf9a7"
        digest = "a" * 64
        old = "hermes-agent:abc1234-hbbbbbbbbbbbb"
        candidate = f"hermes-agent:{sha[:7]}-h{digest[:12]}"
        with mock.patch.object(UPDATER, "resolve_target", return_value=(sha, 0, True)), \
             mock.patch.object(UPDATER, "runtime_patch", return_value=("/trusted.patch", digest)), \
             mock.patch.object(UPDATER, "current_image", return_value=""), \
             mock.patch.object(UPDATER, "personal_deployments", return_value=[]), \
             mock.patch.object(UPDATER, "fleet_is_converged", return_value=(False, "mixed")), \
             mock.patch.object(UPDATER, "build_candidate"), \
             mock.patch.object(UPDATER, "contract_check", return_value=(True, "ok")), \
             mock.patch.object(
                 UPDATER,
                 "roll_pilot",
                 side_effect=[
                     (True, "candidate healthy", old),
                     (True, "rollback healthy", candidate),
                 ],
             ) as roll_pilot, \
             mock.patch.object(UPDATER, "containers_for_project", return_value=["pilot"]), \
             mock.patch.object(UPDATER, "container_compose_service", return_value="marlon-company"), \
             mock.patch.object(UPDATER, "wait_healthy", return_value=(False, "degraded")) as health, \
             mock.patch.object(UPDATER.time, "sleep"), \
             mock.patch.object(UPDATER, "post_slack") as notify:
            self.assertEqual(
                UPDATER.do_install(None, False, False, notify=False),
                1,
            )
        notify.assert_not_called()
        health.assert_called_once_with(["pilot"], timeout=60)
        self.assertEqual(
            roll_pilot.call_args_list,
            [
                mock.call(candidate, dry_run=False),
                mock.call(old, dry_run=False),
            ],
        )


class ReleaseWiringTests(unittest.TestCase):
    def test_release_stages_updater_and_repatches_before_hub_flip(self) -> None:
        release = (REPO_ROOT / "deploy" / "release.sh").read_text(encoding="utf-8")
        self.assertIn(
            '"${repo_root}/deploy/hermes-upstream-update"',
            release,
        )
        repatch = release.index("--install --repatch-current --skip-soak --no-notify")
        hub_flip = release.index('ln -sfn "$release_dir"')
        self.assertLess(repatch, hub_flip)

    def test_installer_places_root_owned_patch_and_updater(self) -> None:
        installer = (REPO_ROOT / "hermes-hub" / "runtime-worker" / "install-runtime-worker.sh").read_text(
            encoding="utf-8"
        )
        self.assertIn("install -m 0500 -o root -g root", installer)
        self.assertIn("/usr/local/sbin/hermes-upstream-update", installer)
        self.assertIn("install -m 0444 -o root -g root", installer)
        self.assertIn("hermes-agent-api-server-session-chat-v1.patch", installer)
        self.assertIn("hermes-agent-browser-multimodal.patch", installer)
        self.assertRegex(installer, r'install -m 0444 -o root -g root \\\n  "\$\{browser_patch_source\}"')
        preflight = installer.index('for patch_source in "${runtime_patch_source}" "${browser_patch_source}"')
        self.assertLess(preflight, installer.index('install -d -m 0700'))

    def test_runtime_composes_have_no_legacy_image_fallback(self) -> None:
        infra = REPO_ROOT / "hermes-hub" / "infra" / "runtime"
        for name in (
            "compose.employee.yaml",
            "compose.personal.yaml",
            "compose.pilot.yaml",
            "compose.pilot.hardened-current.yaml",
        ):
            text = (infra / name).read_text(encoding="utf-8")
            self.assertNotIn("HERMES_IMAGE:-", text, name)
            self.assertNotIn("hermes-agent:1be70d6", text, name)
            self.assertIn("HERMES_IMAGE:?", text, name)


if __name__ == "__main__":
    unittest.main()
