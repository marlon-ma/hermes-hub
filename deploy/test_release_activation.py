#!/usr/bin/env python3
"""Behavior tests for release.sh's file-backed activation and rollback."""

from __future__ import annotations

import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parents[1]
RELEASE_SH = REPO_ROOT / "deploy" / "release.sh"
UPSTREAM_UPDATER = REPO_ROOT / "deploy" / "hermes-upstream-update"


def _q(value: str | Path) -> str:
    return shlex.quote(str(value))


class ReleaseActivationTests(unittest.TestCase):
    def _run_bash(self, script: str, *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        merged_env = os.environ.copy()
        if env:
            merged_env.update(env)
        return subprocess.run(
            ["/bin/bash", "-c", script],
            cwd=REPO_ROOT,
            env=merged_env,
            text=True,
            capture_output=True,
            check=False,
        )

    def _source_with_local_ssh(self) -> str:
        return f"""
source {_q(RELEASE_SH)}
ssh() {{
  local _host="$1"
  shift
  /bin/bash -c "$1"
}}
"""

    def _remote_body(self, marker: str) -> str:
        source = RELEASE_SH.read_text(encoding="utf-8")
        match = re.search(
            rf"<<'{re.escape(marker)}'.*?\n(#!/usr/bin/env bash\n.*?)\n{re.escape(marker)}\n",
            source,
            flags=re.DOTALL,
        )
        self.assertIsNotNone(match, f"missing {marker} body")
        return match.group(1)

    def test_stdin_eating_child_cannot_consume_flip_and_script_is_cleaned(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes release transport ") as temp:
            root = Path(temp)
            control = root / "control dir"
            control.mkdir()
            remote_script = control / "activate 'quoted'.sh"
            sentinel = root / "flip sentinel.txt"
            expected = "flip still executed"
            shell = self._source_with_local_ssh() + f"""
_release_run_remote_script \
  local {_q(remote_script)} {_q(sentinel)} {_q(expected)} <<'REMOTE_TEST'
#!/usr/bin/env bash
set -euo pipefail
if mode="$(stat -c '%a' "$0" 2>/dev/null)"; then
  :
else
  mode="$(stat -f '%Lp' "$0")"
fi
[ "$mode" = 700 ]
# This reproduces the production failure mode: the installer used to inherit
# the `bash -s` source stream and consume every command below it.
cat >/dev/null
printf '%s\n' "$2" > "$1"
REMOTE_TEST
[ "$(cat {_q(sentinel)})" = {_q(expected)} ]
[ ! -e {_q(remote_script)} ]
"""
            result = self._run_bash(shell)
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)

    def test_remote_failure_status_is_preserved_and_script_is_cleaned(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes release failure ") as temp:
            remote_script = Path(temp) / "activation.sh"
            shell = self._source_with_local_ssh() + f"""
set +e
_release_run_remote_script local {_q(remote_script)} <<'REMOTE_TEST'
#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
exit 23
REMOTE_TEST
rc=$?
set -e
[ "$rc" -eq 23 ]
[ ! -e {_q(remote_script)} ]
"""
            result = self._run_bash(shell)
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)

    def test_missing_smoke_employee_fails_before_any_remote_command(self) -> None:
        env = os.environ.copy()
        env.pop("HERMES_SMOKE_EMAIL", None)
        result = subprocess.run(
            ["/bin/bash", str(RELEASE_SH), "--target", "staging"],
            cwd=REPO_ROOT,
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("HERMES_SMOKE_EMAIL is required", result.stderr)
        self.assertNotIn("gate 1", result.stdout + result.stderr)

    def test_sealed_upstream_updater_is_executable(self) -> None:
        self.assertTrue(
            os.access(UPSTREAM_UPDATER, os.X_OK),
            "the sealed runtime updater must retain an executable Git mode",
        )
        source = RELEASE_SH.read_text(encoding="utf-8")
        executable_check = '[ -x "$upstream_updater_source" ]'
        self.assertIn(executable_check, source)
        self.assertLess(source.index(executable_check), source.index("gate 1: migration-ledger parity"))

    def test_release_contract_seals_privileged_payload_and_checks_reconciler(self) -> None:
        source = RELEASE_SH.read_text(encoding="utf-8")
        activation = self._remote_body("REMOTE_ACTIVATION")
        gate = self._remote_body("REMOTE_GATE_3")
        self.assertIn('release_control_parent="/run/hermes-release"', source)
        self.assertIn('"${sealed_payload_dir}/runtime-worker/install-runtime-worker.sh"', activation)
        self.assertIn('/bin/bash "${sealed_payload_dir}/runtime-worker/install-runtime-worker.sh"', activation)
        self.assertNotIn('"${release_dir}/runtime-worker/install-runtime-worker.sh"', activation)
        self.assertNotIn("test -x ${sealed_installer}", source)
        self.assertNotIn("test -x ${sealed_updater}", source)
        self.assertIn("stat -c %a", source)
        self.assertIn('if ! gateway_names="$(sudo -u hermes', activation)
        self.assertNotIn("| grep 'tool-gateway'", activation)
        self.assertIn("hermes-runtime-reconciler", gate)
        self.assertIn("systemctl is-enabled hermes-runtime-reconciler", gate)
        self.assertIn('prune_remote_cmd="python3 -', source)
        self.assertIn('--base $(_release_quote "$REMOTE_BASE")', source)

    def test_smoke_loopback_matches_target_and_supports_override(self) -> None:
        source = RELEASE_SH.read_text(encoding="utf-8")
        gate = self._remote_body("REMOTE_GATE_3")
        prod = re.search(r"prod\)(.*?)\n    ;;", source, flags=re.DOTALL)
        staging = re.search(r"staging\)(.*?)\n    ;;", source, flags=re.DOTALL)
        self.assertIsNotNone(prod)
        self.assertIsNotNone(staging)
        self.assertIn('default_hub_base_url="http://127.0.0.1:3000"', prod.group(1))
        self.assertIn('default_hub_base_url="http://127.0.0.1:3001"', staging.group(1))
        self.assertIn('HUB_BASE_URL="${HERMES_HUB_BASE_URL:-$default_hub_base_url}"', source)
        self.assertIn('hub_base_url="${9:?}"', gate)
        self.assertIn('--base-url "$hub_base_url"', gate)

    def test_gate_3_rejects_current_that_is_not_this_release(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes gate current ") as temp:
            root = Path(temp)
            base = root / "base"
            expected = base / "releases" / "expected"
            old = base / "releases" / "old"
            expected.mkdir(parents=True)
            old.mkdir(parents=True)
            (base / "current").symlink_to(old)
            (expected / ".release-identity").write_text("tag-sha\n", encoding="utf-8")
            gate = root / "gate.sh"
            gate.write_text(self._remote_body("REMOTE_GATE_3"), encoding="utf-8")
            result = subprocess.run(
                [
                    "/bin/bash",
                    str(gate),
                    "hub",
                    "worker",
                    str(base),
                    str(root / "hub.env"),
                    "",
                    str(expected.resolve()),
                    "tag-sha",
                    str(root / "sealed-smoke.py"),
                    "http://127.0.0.1:3001",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("expected exactly", result.stderr)

    def test_gate_3_rejects_wrong_release_tag_before_smoke(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes gate identity ") as temp:
            root = Path(temp)
            base = root / "base"
            expected = base / "releases" / "expected"
            expected.mkdir(parents=True)
            (base / "current").symlink_to(expected)
            (expected / ".release-identity").write_text("different-sha\n", encoding="utf-8")
            gate = root / "gate.sh"
            gate.write_text(self._remote_body("REMOTE_GATE_3"), encoding="utf-8")
            result = subprocess.run(
                [
                    "/bin/bash",
                    str(gate),
                    "hub",
                    "worker",
                    str(base),
                    str(root / "hub.env"),
                    "",
                    str(expected.resolve()),
                    "expected-tag-sha",
                    str(root / "sealed-smoke.py"),
                    "http://127.0.0.1:3001",
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("release identity marker", result.stderr)

    def _fake_remote_tools(self, root: Path) -> tuple[Path, Path]:
        fake_bin = root / "fake-bin"
        fake_bin.mkdir()
        systemctl_log = root / "systemctl.log"
        tools = {
            "systemctl": """#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"
exit 0
""",
            # Production is GNU/Linux; translate the atomic GNU mv flags for
            # the macOS development runner while keeping the same rename.
            "mv": """#!/usr/bin/env python3
import os
import subprocess
import sys

if sys.argv[1:2] == ["-Tf"]:
    os.replace(sys.argv[2], sys.argv[3])
else:
    raise SystemExit(subprocess.call(["/bin/mv", *sys.argv[1:]]))
""",
            # release.sh intentionally uses GNU sed -i on the droplet.
            "sed": """#!/usr/bin/env bash
set -euo pipefail
if /usr/bin/sed --version >/dev/null 2>&1; then
  exec /usr/bin/sed "$@"
fi
if [ "${1:-}" = -i ]; then
  shift
  exec /usr/bin/sed -i '' "$@"
fi
exec /usr/bin/sed "$@"
""",
        }
        for name, content in tools.items():
            path = fake_bin / name
            path.write_text(content, encoding="utf-8")
            path.chmod(0o755)
        return fake_bin, systemctl_log

    def test_completed_worker_rollout_keeps_new_identity_and_only_restarts_old_hub(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes rollback ") as temp:
            root = Path(temp)
            base = root / "remote base"
            old_release = base / "releases" / "old good"
            failed_release = base / "releases" / "failed new"
            control = failed_release / ".release-control"
            old_release.mkdir(parents=True)
            control.mkdir(parents=True)
            (base / "current").symlink_to(failed_release)
            (control / "hub-release.before").write_text("SENTRY_RELEASE=old-tag\n", encoding="utf-8")
            (control / "worker-release.before").write_text("HERMES_RELEASE=old-tag\n", encoding="utf-8")
            (control / "worker-install.started").write_text("new-tag\n", encoding="utf-8")
            (control / "worker-install.completed").write_text("new-tag\n", encoding="utf-8")
            hub_env = root / "hub env"
            worker_env = root / "worker env"
            hub_env.write_text("OTHER=1\nSENTRY_RELEASE=new-tag\n", encoding="utf-8")
            worker_env.write_text("HERMES_RELEASE=new-tag\nOTHER=2\n", encoding="utf-8")
            rollback_script = control / "rollback 'quoted'.sh"
            fake_bin, systemctl_log = self._fake_remote_tools(root)

            shell = self._source_with_local_ssh() + f"""
_release_rollback_current \
  local {_q(rollback_script)} {_q(base)} {_q(failed_release.resolve())} {_q(old_release.resolve())} \
  hub-service worker-service {_q(hub_env)} {_q(worker_env)} {_q(control)} new-tag
[ ! -e {_q(rollback_script)} ]
"""
            result = self._run_bash(
                shell,
                env={
                    "PATH": f"{fake_bin}:{os.environ['PATH']}",
                    "SYSTEMCTL_LOG": str(systemctl_log),
                },
            )
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
            self.assertEqual((base / "current").resolve(), old_release.resolve())
            self.assertIn("SENTRY_RELEASE=old-tag", hub_env.read_text(encoding="utf-8"))
            self.assertNotIn("SENTRY_RELEASE=new-tag", hub_env.read_text(encoding="utf-8"))
            self.assertIn("HERMES_RELEASE=new-tag", worker_env.read_text(encoding="utf-8"))
            self.assertNotIn("HERMES_RELEASE=old-tag", worker_env.read_text(encoding="utf-8"))
            calls = systemctl_log.read_text(encoding="utf-8")
            self.assertIn("daemon-reload", calls)
            self.assertIn("restart hub-service\n", calls)
            self.assertNotIn("restart hub-service worker-service", calls)
            self.assertIn("is-active hub-service worker-service hermes-connection-broker", calls)
            self.assertIn("forward-compatible rollout retained", result.stdout)

    def test_pre_worker_failure_restores_both_identities_and_restarts_all_services(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes pre-worker rollback ") as temp:
            root = Path(temp)
            base = root / "base"
            old_release = base / "releases" / "old"
            failed_release = base / "releases" / "failed"
            control = root / "root-control"
            old_release.mkdir(parents=True)
            failed_release.mkdir(parents=True)
            control.mkdir()
            (base / "current").symlink_to(old_release)
            (control / "hub-release.before").write_text("SENTRY_RELEASE=old\n", encoding="utf-8")
            (control / "worker-release.before").write_text("HERMES_RELEASE=old\n", encoding="utf-8")
            hub_env = root / "hub.env"
            worker_env = root / "worker.env"
            hub_env.write_text("SENTRY_RELEASE=new\n", encoding="utf-8")
            worker_env.write_text("HERMES_RELEASE=new\n", encoding="utf-8")
            rollback_script = control / "rollback.sh"
            fake_bin, systemctl_log = self._fake_remote_tools(root)
            shell = self._source_with_local_ssh() + f"""
_release_rollback_current \
  local {_q(rollback_script)} {_q(base)} {_q(failed_release.resolve())} {_q(old_release.resolve())} \
  hub-service worker-service {_q(hub_env)} {_q(worker_env)} {_q(control)} new
"""
            result = self._run_bash(
                shell,
                env={"PATH": f"{fake_bin}:{os.environ['PATH']}", "SYSTEMCTL_LOG": str(systemctl_log)},
            )
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
            self.assertIn("SENTRY_RELEASE=old", hub_env.read_text(encoding="utf-8"))
            self.assertIn("HERMES_RELEASE=old", worker_env.read_text(encoding="utf-8"))
            self.assertIn(
                "restart hub-service worker-service hermes-connection-broker",
                systemctl_log.read_text(encoding="utf-8"),
            )

    def test_incomplete_worker_install_rolls_back_hub_without_restarting_mixed_worker(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes partial-worker rollback ") as temp:
            root = Path(temp)
            base = root / "base"
            old_release = base / "releases" / "old"
            failed_release = base / "releases" / "failed"
            control = root / "root-control"
            old_release.mkdir(parents=True)
            failed_release.mkdir(parents=True)
            control.mkdir()
            (base / "current").symlink_to(old_release)
            (control / "hub-release.before").write_text("SENTRY_RELEASE=old\n", encoding="utf-8")
            (control / "worker-release.before").write_text("HERMES_RELEASE=old\n", encoding="utf-8")
            (control / "worker-install.started").write_text("new\n", encoding="utf-8")
            hub_env = root / "hub.env"
            worker_env = root / "worker.env"
            hub_env.write_text("SENTRY_RELEASE=new\n", encoding="utf-8")
            worker_env.write_text("HERMES_RELEASE=new\n", encoding="utf-8")
            rollback_script = control / "rollback.sh"
            fake_bin, systemctl_log = self._fake_remote_tools(root)
            shell = self._source_with_local_ssh() + f"""
set +e
_release_rollback_current \
  local {_q(rollback_script)} {_q(base)} {_q(failed_release.resolve())} {_q(old_release.resolve())} \
  hub-service worker-service {_q(hub_env)} {_q(worker_env)} {_q(control)} new
rc=$?
set -e
[ "$rc" -eq 2 ]
[ ! -e {_q(rollback_script)} ]
"""
            result = self._run_bash(
                shell,
                env={"PATH": f"{fake_bin}:{os.environ['PATH']}", "SYSTEMCTL_LOG": str(systemctl_log)},
            )
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
            self.assertEqual((base / "current").resolve(), old_release.resolve())
            self.assertIn("SENTRY_RELEASE=old", hub_env.read_text(encoding="utf-8"))
            self.assertIn("HERMES_RELEASE=new", worker_env.read_text(encoding="utf-8"))
            calls = systemctl_log.read_text(encoding="utf-8")
            self.assertIn("restart hub-service\n", calls)
            self.assertNotIn("restart hub-service worker-service", calls)
            self.assertIn("manual worker/runtime inspection required", result.stderr)

    def test_rollback_refuses_unexpected_current_and_cleans_script(self) -> None:
        with tempfile.TemporaryDirectory(prefix="hermes rollback mismatch ") as temp:
            root = Path(temp)
            base = root / "base"
            old_release = base / "releases" / "old"
            failed_release = base / "releases" / "failed"
            unexpected = base / "releases" / "somebody-elses-release"
            control = failed_release / ".release-control"
            for directory in (old_release, control, unexpected):
                directory.mkdir(parents=True)
            (base / "current").symlink_to(unexpected)
            rollback_script = control / "rollback.sh"
            hub_env = root / "hub.env"
            worker_env = root / "worker.env"
            hub_env.write_text("SENTRY_RELEASE=new\n", encoding="utf-8")
            worker_env.write_text("HERMES_RELEASE=new\n", encoding="utf-8")
            fake_bin, systemctl_log = self._fake_remote_tools(root)
            shell = self._source_with_local_ssh() + f"""
set +e
_release_rollback_current \
  local {_q(rollback_script)} {_q(base)} {_q(failed_release.resolve())} {_q(old_release.resolve())} \
  hub-service worker-service {_q(hub_env)} {_q(worker_env)} {_q(control)} new
rc=$?
set -e
[ "$rc" -ne 0 ]
[ ! -e {_q(rollback_script)} ]
"""
            result = self._run_bash(
                shell,
                env={
                    "PATH": f"{fake_bin}:{os.environ['PATH']}",
                    "SYSTEMCTL_LOG": str(systemctl_log),
                },
            )
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
            self.assertEqual((base / "current").resolve(), unexpected.resolve())
            self.assertFalse(systemctl_log.exists(), "services must not restart after rollback target mismatch")


if __name__ == "__main__":
    unittest.main()
