"""upstream_drift.py: the static drift report is honest about conflicts and
about which private upstream symbols the worker still finds."""

from __future__ import annotations

import pathlib
import tempfile
import textwrap
import unittest
from unittest import mock

import upstream_drift as DRIFT


MERGED = textwrap.dedent(
    """\
    class Adapter:
        def __init__(self):
            self.a = 1
    <<<<<<< upstream
            self.b = 2
            self.c = 3
    ||||||| base
            self.b = 2
    =======
            self.b = 2
            self.stop_events = {}
    >>>>>>> patch
            self.d = 4

        async def _handle_stream(self, request):
            x = 1
    <<<<<<< upstream
            y = 2
    =======
            y = 3
            z = 4
            w = 5
    >>>>>>> patch
            return x
    """
)


class ConflictParserTests(unittest.TestCase):
    def test_reports_each_block_with_sizes_and_enclosing_function(self) -> None:
        conflicts = DRIFT.parse_conflicts(MERGED)
        self.assertEqual(
            [(c.function, c.ours, c.base, c.theirs) for c in conflicts],
            [("__init__", 2, 1, 2), ("_handle_stream", 1, 0, 3)],
        )
        self.assertEqual(conflicts[0].line, 4)

    def test_clean_merge_has_no_conflicts(self) -> None:
        self.assertEqual(DRIFT.parse_conflicts("def f():\n    return 1\n"), [])


class PatchHeaderTests(unittest.TestCase):
    def test_reads_the_files_and_base_blob_from_the_patch(self) -> None:
        patch = DRIFT.DEFAULT_PATCH.read_text(encoding="utf-8")
        self.assertEqual(DRIFT.patched_files(patch), ["gateway/platforms/api_server.py"])
        self.assertRegex(DRIFT.patch_base_blob(patch) or "", r"^[0-9a-f]{7,40}$")

    def test_default_set_includes_browser_patch(self) -> None:
        self.assertEqual([p.name for p in DRIFT.DEFAULT_PATCHES], [
            "hermes-agent-api-server-session-chat-v1.patch", "hermes-agent-browser-multimodal.patch",
        ])

    def test_multifile_replay_selects_only_the_requested_file(self) -> None:
        text = "header\ndiff --git a/tools/a.py b/tools/a.py\nindex abc1234..def1234\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/tools/b.py b/tools/b.py\nnew file mode 100644\n--- /dev/null\n+++ b/tools/b.py\n@@ -0,0 +1 @@\n+c\n"
        selected = DRIFT.patch_for_file(text, "tools/b.py")
        self.assertNotIn("tools/a.py", selected)
        self.assertIn("+++ b/tools/b.py", selected)

    def test_report_checks_complete_patch_set_and_records_each_digest(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            patches = [root / "api.patch", root / "browser.patch"]
            for patch, relative in zip(patches, ["gateway/platforms/api_server.py", "tools/browser_multimodal.py"]):
                patch.write_text(f"diff --git a/{relative} b/{relative}\n")
            with mock.patch.object(DRIFT, "run", return_value=mock.Mock(stdout="abc1234", returncode=0)), \
                 mock.patch.object(DRIFT, "git_apply_check", return_value=(False, "browser rejected")) as check, \
                 mock.patch.object(DRIFT, "load_python_contract", return_value={}), \
                 mock.patch.object(DRIFT, "scan_symbols", return_value=[]):
                report = DRIFT.build_report(upstream=root, patches=patches, base_sha=None, contract=root / "contract", label="fixture")
            check.assert_called_once_with(root, patches)
            self.assertFalse(report["applies_exactly"])
            self.assertEqual(len(report["patches"]), 2)
            self.assertRegex(report["patch_set_digest"], r"^[0-9a-f]{64}$")
            self.assertIn("tools/browser_multimodal.py", report["patched_files"])


class SymbolScanTests(unittest.TestCase):
    def test_finds_defs_classes_and_assignments_and_missing_keywords(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "hermes_cli").mkdir()
            (root / "hermes_cli" / "mcp_config.py").write_text(textwrap.dedent(
                """\
                _KNOWN = 1
                def _env_key_for_server(name):
                    return name
                async def _probe_single_server(name, cfg, *, timeout=5.0):
                    return []
                class HermesTokenStorage:
                    pass
                _GLOBAL_DEFAULTS: dict = {}
                """
            ), encoding="utf-8")
            statuses = DRIFT.scan_symbols(root, {
                "hermes_cli.mcp_config": {
                    "_env_key_for_server": (),
                    "_probe_single_server": ("connect_timeout",),
                    "_save_mcp_server": (),
                    "HermesTokenStorage": (),
                    "_GLOBAL_DEFAULTS": (),
                },
                "tools.gone": {"whatever": ()},
            })
            by_name = {(s.module, s.symbol): s for s in statuses}
            self.assertTrue(by_name[("hermes_cli.mcp_config", "_env_key_for_server")].present)
            self.assertTrue(by_name[("hermes_cli.mcp_config", "HermesTokenStorage")].present)
            self.assertTrue(by_name[("hermes_cli.mcp_config", "_GLOBAL_DEFAULTS")].present)
            self.assertFalse(by_name[("hermes_cli.mcp_config", "_save_mcp_server")].present)
            probe = by_name[("hermes_cli.mcp_config", "_probe_single_server")]
            self.assertTrue(probe.present)
            self.assertEqual(probe.keywords_missing, ["connect_timeout"])
            self.assertFalse(by_name[("tools.gone", "whatever")].present)

    def test_the_real_contract_loads(self) -> None:
        contract = DRIFT.load_python_contract(DRIFT.DEFAULT_CONTRACT)
        self.assertIn("hermes_cli.mcp_config", contract)
        self.assertIn("_save_bearer_auth_token", contract["hermes_cli.mcp_config"])


class MarkdownTests(unittest.TestCase):
    def test_summary_names_the_blockers(self) -> None:
        report = {
            "label": "v2026.8.31", "upstream_describe": "v2026.8.31", "upstream_head": "a" * 40,
            "patch": "p.patch", "applies_exactly": False, "apply_detail": "error: patch failed",
            "merge_note": "gateway/platforms/api_server.py: 2 conflict block(s)",
            "commits_touching_patched_files": 9,
            "conflicts": [{"file": "gateway/platforms/api_server.py", "line": 10, "function": "_run", "ours": 1, "base": 2, "theirs": 3}],
            "symbols": [
                {"module": "hermes_cli.mcp_config", "symbol": "_save_mcp_server", "present": False, "keywords_missing": []},
                {"module": "hermes_cli.config", "symbol": "save_env_value", "present": True, "keywords_missing": []},
            ],
        }
        text = DRIFT.render_markdown(report)
        self.assertIn("does not apply", text)
        self.assertIn("| gateway/platforms/api_server.py | 10 | `_run` | 1 | 2 | 3 |", text)
        self.assertIn("`hermes_cli.mcp_config._save_mcp_server` — missing", text)
        self.assertIn("touching the patched file(s) since the base: 9", text)


if __name__ == "__main__":
    unittest.main()
