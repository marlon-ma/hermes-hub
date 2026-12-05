from __future__ import annotations

import importlib.util
import io
import pathlib
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

PATH = pathlib.Path(__file__).with_name("hawala_sql_read.py")
SPEC = importlib.util.spec_from_file_location("hawala_sql_read", PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class BoundedQueryTests(unittest.TestCase):
    def test_wraps_and_caps_without_touching_the_callers_pagination(self) -> None:
        # 2026-09-08: the old guard appended a second LIMIT after "LIMIT 200
        # OFFSET 0" and the replica answered "syntax error at or near LIMIT".
        sql = "SELECT id FROM public.card_accounts ORDER BY id LIMIT 200 OFFSET 200"
        self.assertEqual(
            MOD.bounded_query(sql, cap=1000),
            "SELECT * FROM (SELECT id FROM public.card_accounts ORDER BY id LIMIT 200 OFFSET 200) AS hawala_read LIMIT 1001",
        )

    def test_with_queries_comments_parens_and_trailing_semicolon_are_fine(self) -> None:
        sql = "-- daily cut\nWITH x AS (SELECT 1 AS n) SELECT n FROM x;"
        self.assertEqual(
            MOD.bounded_query(sql, cap=5),
            "SELECT * FROM (WITH x AS (SELECT 1 AS n) SELECT n FROM x) AS hawala_read LIMIT 6",
        )
        self.assertTrue(MOD.bounded_query("(select 1)", cap=5).startswith("SELECT * FROM ((select 1))"))

    def test_rejects_non_reads_and_multiple_statements_with_a_reason(self) -> None:
        for sql, reason in (
            ("--help", "empty"),  # a bare comment line strips to nothing; main() handles --help before this
            ("EXPLAIN SELECT 1", "only SELECT/WITH"),
            ("SELECT 1; DROP TABLE x", "one statement"),
            ("WITH d AS (DELETE FROM t RETURNING 1) SELECT * FROM d", "found DELETE"),
            ("", "empty"),
        ):
            with self.subTest(sql=sql), self.assertRaises(ValueError) as caught:
                MOD.bounded_query(sql, cap=5)
            self.assertIn(reason, str(caught.exception))

    def test_column_names_like_created_at_do_not_trip_the_mutation_guard(self) -> None:
        MOD.bounded_query("SELECT created_at, updated_at FROM t", cap=5)

    def test_max_rows_reads_env_and_clamps(self) -> None:
        with mock.patch.dict(MOD.os.environ, {"HAWALA_SQL_MAX_ROWS": "20"}):
            self.assertEqual(MOD.max_rows(), 20)
        with mock.patch.dict(MOD.os.environ, {"HAWALA_SQL_MAX_ROWS": "nope"}):
            self.assertEqual(MOD.max_rows(), MOD.DEFAULT_MAX_ROWS)
        with mock.patch.dict(MOD.os.environ, {"HAWALA_SQL_MAX_ROWS": "999999"}):
            self.assertEqual(MOD.max_rows(), 50_000)


class MainTests(unittest.TestCase):
    def test_help_prints_usage_and_exits_zero(self) -> None:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = MOD.main(["--help"])
        self.assertEqual(code, 0)
        self.assertIn("usage: hawala-sql-read", out.getvalue())

    def test_blocked_queries_are_one_line_on_stderr_exit_2(self) -> None:
        err = io.StringIO()
        with mock.patch.dict(MOD.os.environ, {"HAWALA_REPLICA_URL": "postgres://x"}), redirect_stderr(err):
            code = MOD.main(["UPDATE t SET a = 1"])
        self.assertEqual(code, 2)
        self.assertTrue(err.getvalue().startswith("blocked: "))

    def test_database_errors_are_one_line_on_stderr_exit_1(self) -> None:
        with mock.patch.dict(MOD.os.environ, {"HAWALA_REPLICA_URL": "postgres://x"}):
            with mock.patch.object(MOD, "run_query", return_value=(1, None, "error: SyntaxError: syntax error at or near \"LIMIT\"")):
                err = io.StringIO()
                with redirect_stderr(err):
                    code = MOD.main(["SELECT 1"])
        self.assertEqual(code, 1)
        self.assertEqual(err.getvalue().strip(), 'error: SyntaxError: syntax error at or near "LIMIT"')

    def test_truncation_is_reported_in_the_payload(self) -> None:
        with mock.patch.dict(MOD.os.environ, {"HAWALA_REPLICA_URL": "postgres://x", "HAWALA_SQL_MAX_ROWS": "2"}):
            with mock.patch.object(MOD, "run_query", return_value=(0, {"columns": ["n"], "rows": [[1], [2]], "row_count": 2, "truncated": True, "max_rows": 2}, None)) as run:
                out = io.StringIO()
                with redirect_stdout(out):
                    code = MOD.main(["SELECT n FROM t"])
        self.assertEqual(code, 0)
        self.assertIn('"truncated": true', out.getvalue())
        self.assertEqual(run.call_args.args[1], "SELECT * FROM (SELECT n FROM t) AS hawala_read LIMIT 3")


if __name__ == "__main__":
    unittest.main()
