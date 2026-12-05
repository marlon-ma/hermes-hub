"""The browser identity is a signed execution context, never a tool argument."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

MODULE_PATH = Path(__file__).with_name("browser_context.py")
SPEC = importlib.util.spec_from_file_location("browser_context", MODULE_PATH) if MODULE_PATH.exists() else None
CTX = importlib.util.module_from_spec(SPEC) if SPEC else None
if SPEC:
    SPEC.loader.exec_module(CTX)

RUNTIME = "11111111-2222-4333-8444-555555555555"
OTHER = "99999999-8888-4777-8666-555555555555"
SECRET = "a" * 64


class BrowserContextTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(CTX, "A trusted browser context signer/verifier is required")

    def test_signed_token_binds_the_profile_and_runtime(self):
        token = CTX.issue_context_token(SECRET, RUNTIME, "support-triage", now=100, ttl=60)
        self.assertEqual(CTX.verify_context_token(token, SECRET, RUNTIME, now=101), "support-triage")
        with self.assertRaises(ValueError):
            CTX.verify_context_token(token, SECRET, OTHER, now=101)

    def test_tampered_expired_future_and_rotated_tokens_fail_closed(self):
        token = CTX.issue_context_token(SECRET, RUNTIME, "support-triage", now=100, ttl=60)
        for candidate, secret, now in ((token[:-4] + "ABCD", SECRET, 101), (token, SECRET, 160),
                                        (token, SECRET, 50), (token, "b" * 64, 101), ("support-triage", SECRET, 101)):
            with self.subTest(candidate=candidate[:10], now=now), self.assertRaises(ValueError):
                CTX.verify_context_token(candidate, secret, RUNTIME, now=now)

    def test_profile_path_traversal_and_weak_secret_are_rejected(self):
        for profile, secret in (("../other", SECRET), ("support", "short"), ("", SECRET)):
            with self.subTest(profile=profile), self.assertRaises(ValueError):
                CTX.issue_context_token(secret, RUNTIME, profile, now=100)

    def test_signing_key_is_stable_private_and_outside_runtime_data(self):
        with tempfile.TemporaryDirectory() as directory:
            path = CTX.context_key_path(RUNTIME, Path(directory))
            self.assertEqual(path.parent, Path(directory) / "secrets" / "browser-context" / RUNTIME)
            first = CTX.ensure_signing_key(path)
            self.assertEqual(first, CTX.ensure_signing_key(path))
            self.assertEqual(first, CTX.load_signing_key(path))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertNotIn("profiles", path.parts)

    def test_symlink_key_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "target"
            target.write_text(json.dumps({"secret": SECRET}))
            link = Path(directory) / "link"
            link.symlink_to(target)
            with self.assertRaises(ValueError):
                CTX.ensure_signing_key(link)

    def test_existing_personal_targets_bootstrap_before_compose_mounts(self):
        self.assertTrue(hasattr(CTX,"bootstrap_signing_keys"))
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);targets=root/"targets.json"
            targets.write_text(json.dumps({RUNTIME:{"workspace_mode":"personal"},OTHER:{"workspace_mode":"company"}}))
            targets.chmod(0o600)
            self.assertEqual(CTX.bootstrap_signing_keys(targets,root),1)
            self.assertTrue(CTX.context_key_path(RUNTIME,root).is_file())
            self.assertFalse(CTX.context_key_path(OTHER,root).exists())
            targets.chmod(0o644)
            with self.assertRaises(ValueError): CTX.bootstrap_signing_keys(targets,root)


if __name__ == "__main__":
    unittest.main()
