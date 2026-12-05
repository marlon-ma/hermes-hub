import importlib.util
import contextlib
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

SOURCE = Path(__file__).resolve().parents[1] / "caddy" / "apply-streaming-encode.py"
SPEC = importlib.util.spec_from_file_location("caddy_activation", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ActivationGuards(unittest.TestCase):
    def test_policy_changes_only_the_encode_line(self):
        old = b"example.test {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:3001\n}\n"
        policy = "@hermes_compressible not path /api/hermes/chat\nencode @hermes_compressible zstd gzip\n"
        self.assertEqual(MODULE.candidate_bytes(old, policy), b"example.test {\n\t@hermes_compressible not path /api/hermes/chat\n\tencode @hermes_compressible zstd gzip\n\treverse_proxy 127.0.0.1:3001\n}\n")

    def test_ambiguous_and_already_changed_configs_refused(self):
        for old in (b"encode gzip\n", b"encode zstd gzip\nencode zstd gzip\n", b"@hermes_compressible not path /x\nencode zstd gzip\n"):
            with self.subTest(old=old), self.assertRaises(RuntimeError):
                MODULE.candidate_bytes(old, "policy")

    def test_log_redaction_preserves_existing_streaming_policy_and_other_fields(self):
        old = b"fields {\n request>headers>Cookie delete\n request>uri query {\n  delete hubToken\n }\n}\n@hermes_compressible not path /api/hermes/chat\nencode @hermes_compressible zstd gzip\n"
        policy = MODULE.LOG_POLICY.read_text()
        changed = MODULE.candidate_bytes(old, policy, "liveview-log-redaction")
        self.assertIn(b"request>headers>Cookie delete", changed)
        self.assertIn(b"delete hubToken", changed)
        self.assertIn(b"delete ticket", changed)
        self.assertTrue(changed.endswith(b"@hermes_compressible not path /api/hermes/chat\nencode @hermes_compressible zstd gzip\n"))
        with self.assertRaises(RuntimeError):
            MODULE.candidate_bytes(changed, policy, "liveview-log-redaction")

    def test_fresh_idle_and_nonidle_expired_invalid_counts(self):
        good = {"checked_at": time.time(), "counts": {"runtime_jobs": 0, "runtime_chat_commands": 0}}
        MODULE.fresh_idle_gate(good)
        for bad in (
            {**good, "checked_at": time.time() - 30},
            {**good, "counts": {"runtime_jobs": 1, "runtime_chat_commands": 0}},
            {**good, "counts": {"runtime_jobs": False, "runtime_chat_commands": 0}},
            {**good, "counts": {"runtime_jobs": 0}},
        ):
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                MODULE.fresh_idle_gate(bad)

    def test_atomic_replace_preserves_permissions_and_rollback_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "Caddyfile"
            path.write_bytes(b"old")
            metadata = {"mode": 0o640, "uid": os.getuid(), "gid": os.getgid()}
            MODULE.atomic_replace(path, b"new", metadata)
            self.assertEqual(path.read_bytes(), b"new")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o640)
            MODULE.atomic_replace(path, b"old", metadata)
            self.assertEqual(path.read_bytes(), b"old")
            self.assertEqual(list(Path(directory).iterdir()), [path])

    def test_receipts_are_private_and_cannot_be_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipt.json"
            MODULE.exclusive(path, b"original")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            with self.assertRaises(FileExistsError):
                MODULE.exclusive(path, b"replacement")
            self.assertEqual(path.read_bytes(), b"original")

    def test_reload_failure_restores_config_and_persists_rollback_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            config = root / "live"
            control = root / "control"
            control.mkdir()
            config.write_bytes(b"old")
            config.chmod(0o640)
            (control / "Caddyfile.before").write_bytes(b"old")
            (control / "Caddyfile.candidate").write_bytes(b"new")
            original_loaded = {"apps": {}}
            manifest = {
                "config": str(config), "before_sha256": MODULE.sha(b"old"),
                "candidate_sha256": MODULE.sha(b"new"),
                "before_loaded_sha256": MODULE.sha(MODULE.canonical(original_loaded)),
                "script_sha256": MODULE.sha(SOURCE.read_bytes()), "caddy_version": "2.6.2",
                "metadata": {"mode": 0o640, "uid": os.getuid(), "gid": os.getgid()},
            }
            (control / "manifest.json").write_text(json.dumps(manifest))
            reloads = []
            def fake_run(command):
                if command[:2] == ["caddy", "version"]:
                    return "2.6.2"
                if command[:2] == ["caddy", "reload"]:
                    reloads.append(config.read_bytes())
                    if len(reloads) == 1:
                        raise RuntimeError("synthetic reload failure")
                return ""
            gate = {"checked_at": time.time(), "counts": {"runtime_jobs": 0, "runtime_chat_commands": 0}}
            with mock.patch.object(MODULE, "run", side_effect=fake_run), \
                    mock.patch.object(MODULE, "loaded", return_value=original_loaded), \
                    mock.patch("sys.stdin", io.StringIO(json.dumps(gate))), \
                    contextlib.redirect_stdout(io.StringIO()), \
                    self.assertRaisesRegex(RuntimeError, "synthetic reload failure"):
                MODULE.activate(SimpleNamespace(control=control))
            self.assertEqual(reloads, [b"new", b"old"])
            self.assertEqual(config.read_bytes(), b"old")
            self.assertEqual(stat.S_IMODE(config.stat().st_mode), 0o640)
            receipt = json.loads((control / "activation-result.json").read_text())
            self.assertEqual(receipt["stage"], "graceful_reload")
            self.assertTrue(receipt["rollback"])


if __name__ == "__main__":
    unittest.main()
