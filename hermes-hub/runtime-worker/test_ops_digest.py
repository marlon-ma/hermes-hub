"""Pure-logic tests for the agent-layer metrics in deploy/hermes-ops-digest.

The journal/docker/openssl paths need the droplet; these cover the functions
that decide what a number means — prompt-budget severity, session-hygiene
severity, the p90 — because a wrong threshold or a silently-skipped line is
how creep goes unnoticed again.
"""

import importlib.machinery
import importlib.util
import pathlib
import sqlite3
import tempfile
import time
import unittest


SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "deploy" / "hermes-ops-digest"
SPEC = importlib.util.spec_from_loader(
    "hermes_ops_digest_test",
    importlib.machinery.SourceFileLoader("hermes_ops_digest_test", str(SCRIPT)),
)
DIGEST = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(DIGEST)


def payload(chars: int, skills: int = 8000, tools: int = 40) -> dict:
    return {
        "system_prompt": {"chars": chars},
        "skills_index": {"chars": skills},
        "tools": {"count": tools},
    }


class PromptSizeLineTests(unittest.TestCase):
    def test_green_under_budget_with_delta(self) -> None:
        sev, line = DIGEST.prompt_size_line("slack", payload(30_207), 30_207, 35_000, 45_000)
        self.assertEqual(sev, 0)
        self.assertIn("prompt[slack]: 30,207 chars", line)
        self.assertIn("(was 30,207)", line)

    def test_warn_and_crit_budgets(self) -> None:
        sev, _ = DIGEST.prompt_size_line("slack", payload(38_196), None, 35_000, 45_000)
        self.assertEqual(sev, 1)
        sev, _ = DIGEST.prompt_size_line("slack", payload(46_000), None, 35_000, 45_000)
        self.assertEqual(sev, 2)

    def test_malformed_payload_returns_none(self) -> None:
        self.assertIsNone(DIGEST.prompt_size_line("slack", {"tools": {}}, None, 35_000, 45_000))
        self.assertIsNone(DIGEST.prompt_size_line("slack", {"system_prompt": {"chars": "many"}}, None, 35_000, 45_000))


class PercentileTests(unittest.TestCase):
    def test_p90_of_known_distribution(self) -> None:
        self.assertEqual(DIGEST.percentile(list(range(1, 101)), 0.9), 90)

    def test_empty_and_single(self) -> None:
        self.assertEqual(DIGEST.percentile([], 0.9), 0)
        self.assertEqual(DIGEST.percentile([42], 0.9), 42)


class SessionStatsTests(unittest.TestCase):
    def make_db(self, rows: list[tuple]) -> pathlib.Path:
        directory = tempfile.mkdtemp()
        path = pathlib.Path(directory) / "state.db"
        conn = sqlite3.connect(path)
        conn.execute(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, ended_at REAL,"
            " last_activity_at REAL, input_tokens INTEGER DEFAULT 0)"
        )
        conn.executemany("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", rows)
        conn.commit()
        conn.close()
        return path

    def test_counts_open_and_active_sessions(self) -> None:
        now = time.time()
        path = self.make_db([
            ("a", "slack", None, now - 100, 50_000),
            ("b", "slack", None, now - 90_000, 10_000),   # open but idle >24h
            ("c", "slack", now - 50, now - 50, 150_000),  # ended, active today
        ])
        stats = DIGEST.session_stats(str(path))
        self.assertEqual(stats, (2, 2, 150_000))

    def test_missing_database_reports_none_not_crash(self) -> None:
        self.assertIsNone(DIGEST.session_stats("/nonexistent/state.db"))

    def test_read_only_never_creates_a_database(self) -> None:
        missing = pathlib.Path(tempfile.mkdtemp()) / "state.db"
        self.assertIsNone(DIGEST.session_stats(str(missing)))
        self.assertFalse(missing.exists())


class SessionLineTests(unittest.TestCase):
    def test_healthy_runtime_is_green(self) -> None:
        sev, line = DIGEST.session_line("u-abc-company", (41, 12, 45_000))
        self.assertEqual(sev, 0)
        self.assertEqual(line, "sessions[u-abc-company]: 41 open, 12 active/24h, p90 prompt 45k tok")

    def test_the_audit_shape_is_not_green(self) -> None:
        # 853 never-archived sessions with 156k-token prompts — the exact state
        # the 2026-08-07 audit found — must page, not blend into a good day.
        sev, _ = DIGEST.session_line("company", (853, 40, 156_000))
        self.assertEqual(sev, 1)
        sev, _ = DIGEST.session_line("company", (901, 40, 156_000))
        self.assertEqual(sev, 2)

    def test_token_creep_alone_goes_yellow(self) -> None:
        sev, _ = DIGEST.session_line("company", (10, 5, 121_000))
        self.assertEqual(sev, 1)


if __name__ == "__main__":
    unittest.main()
