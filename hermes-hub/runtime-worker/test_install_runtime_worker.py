"""Installer contracts for host-side runtime-worker library payloads."""

from __future__ import annotations

import os
import pathlib
import stat
import subprocess
import tempfile
import unittest


SCRIPT = pathlib.Path(__file__).with_name("install-runtime-worker.sh")


class AtomicWorkerLibraryInstallTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.target_root = self.root / "fresh-worker-root"
        self.target_root.mkdir()
        self.source = self.root / "ensure-legacy-skills-disabled.py"
        self.target = self.target_root / "ensure-legacy-skills-disabled.py"
        self.owner = subprocess.run(
            ["id", "-un"], check=True, capture_output=True, text=True
        ).stdout.strip()
        self.group = subprocess.run(
            ["id", "-gn"], check=True, capture_output=True, text=True
        ).stdout.strip()

    def install(self, source: pathlib.Path | None = None) -> subprocess.CompletedProcess[str]:
        selected_source = source or self.source
        command = (
            'source "$1"; '
            'install_worker_lib_file_atomic "$2" "$3" 0400 "$4" "$5" '
            '"Google Workspace skill helper"'
        )
        return subprocess.run(
            [
                "bash",
                "-c",
                command,
                "installer-test",
                str(SCRIPT),
                str(selected_source),
                str(self.target),
                self.owner,
                self.group,
            ],
            check=False,
            capture_output=True,
            text=True,
        )

    def test_fresh_worker_root_receives_exact_new_helper_atomically(self) -> None:
        payload = "#!/usr/bin/env python3\n# supports --check and --write\n"
        self.source.write_text(payload, encoding="utf-8")

        completed = self.install()

        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(self.target.read_text(encoding="utf-8"), payload)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o400)
        self.assertEqual(list(self.target_root.glob(".*.stage.*")), [])

    def test_existing_old_helper_is_replaced_not_retained(self) -> None:
        self.source.write_text("new helper with --check --write\n", encoding="utf-8")
        self.target.write_text("old positional-only helper\n", encoding="utf-8")

        completed = self.install()

        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(
            self.target.read_text(encoding="utf-8"),
            "new helper with --check --write\n",
        )
        self.assertNotIn("old positional-only", self.target.read_text(encoding="utf-8"))
        self.assertEqual(list(self.target_root.glob(".*.stage.*")), [])

    def test_symlink_source_is_rejected_without_touching_old_target(self) -> None:
        real_source = self.root / "real.py"
        real_source.write_text("new helper\n", encoding="utf-8")
        linked_source = self.root / "linked.py"
        linked_source.symlink_to(real_source)
        self.target.write_text("known-good old helper\n", encoding="utf-8")

        completed = self.install(linked_source)

        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("regular non-symlink file", completed.stderr)
        self.assertEqual(
            self.target.read_text(encoding="utf-8"), "known-good old helper\n"
        )
        self.assertEqual(list(self.target_root.glob(".*.stage.*")), [])


class RuntimeServiceActivationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.call_log = self.root / "systemctl.calls"
        systemctl = self.bin_dir / "systemctl"
        systemctl.write_text(
            """#!/usr/bin/env bash
set -u
printf '%s\\n' "$*" >> "${SYSTEMCTL_CALL_LOG:?}"
if [[ "$*" == "${SYSTEMCTL_FAIL_ON:-}" ]]; then
  exit "${SYSTEMCTL_FAIL_CODE:-73}"
fi
""",
            encoding="utf-8",
        )
        systemctl.chmod(0o700)

    def activate(self, fail_on: str = "") -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}{os.pathsep}{env['PATH']}"
        env["SYSTEMCTL_CALL_LOG"] = str(self.call_log)
        env["SYSTEMCTL_FAIL_ON"] = fail_on
        # Disable errexit after sourcing so the helper's explicit return paths,
        # rather than the installer's global `set -e`, enforce fail-closed
        # behavior in this contract test.
        command = (
            'source "$1"; set +e; '
            "activate_runtime_worker_services; status=$?; exit \"$status\""
        )
        return subprocess.run(
            ["bash", "-c", command, "installer-service-test", str(SCRIPT)],
            check=False,
            capture_output=True,
            text=True,
            env=env,
        )

    def calls(self) -> list[str]:
        if not self.call_log.exists():
            return []
        return self.call_log.read_text(encoding="utf-8").splitlines()

    @staticmethod
    def expected_calls() -> list[str]:
        return [
            "daemon-reload",
            (
                "enable hermes-runtime-worker.service "
                "hermes-connection-broker.service "
                "hermes-runtime-reconciler.service"
            ),
            (
                "restart hermes-runtime-worker.service "
                "hermes-connection-broker.service"
            ),
        ]

    def test_reload_enable_and_explicit_restart_run_in_order(self) -> None:
        completed = self.activate()

        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(self.calls(), self.expected_calls())

    def test_each_systemctl_phase_fails_closed(self) -> None:
        expected = self.expected_calls()
        for failed_index, failed_call in enumerate(expected):
            with self.subTest(failed_call=failed_call):
                self.call_log.unlink(missing_ok=True)
                completed = self.activate(failed_call)

                self.assertEqual(completed.returncode, 73, completed.stderr)
                self.assertEqual(self.calls(), expected[: failed_index + 1])


class InstallerOrderingContractTests(unittest.TestCase):
    def test_helper_install_precedes_reconciler_replacement(self) -> None:
        installer = SCRIPT.read_text(encoding="utf-8")
        helper_install = installer.index(
            '"${worker_root}/ensure-legacy-skills-disabled.py"'
        )
        reconciler_install = installer.index(
            '"${repo_root}/runtime-worker/runtime_reconciler.py"'
        )
        self.assertLess(helper_install, reconciler_install)
        self.assertIn(
            '[[ ! -f "${legacy_skills_helper_source}" || '
            '-L "${legacy_skills_helper_source}" ]]',
            installer,
        )

    def test_service_activation_precedes_runtime_convergence(self) -> None:
        installer = SCRIPT.read_text(encoding="utf-8")
        # The first occurrence is the helper definition; this exact standalone
        # call is the main install path covered by the mocked helper tests.
        activation = installer.index("\nactivate_runtime_worker_services\n")
        convergence = installer.index(
            "--apply --interval 0 --require-converged --restart-repaired"
        )
        self.assertLess(activation, convergence)


if __name__ == "__main__":
    unittest.main()
