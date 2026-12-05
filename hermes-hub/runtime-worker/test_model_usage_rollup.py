from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import model_usage_rollup
from model_usage_rollup import ModelUsageRollup, estimate_cost_usd


RUNTIME_A = "11111111-2222-3333-4444-555555555555"
RUNTIME_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


class FakeCompleted:
    def __init__(self, returncode: int = 0, stdout: str = "") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = ""


class FakeBridge:
    def __init__(self, fail_on: set[str] | None = None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.fail_on = fail_on or set()

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        if payload and payload.get("target_model") in self.fail_on:
            raise RuntimeError("boom")
        self.calls.append((table, payload))
        return None


def local_runner(temp_ledger_path: str):
    """Run the in-container aggregation script locally against a temp ledger."""

    def runner(command, **kwargs):
        script = command[-1]
        completed = subprocess.run(
            [sys.executable, "-c", script], capture_output=True, text=True, timeout=30
        )
        return FakeCompleted(completed.returncode, completed.stdout)

    return runner


class EstimateCostTest(unittest.TestCase):
    def test_priced_model_math(self) -> None:
        # gpt-5.6-terra: $2.50 in / $20.00 out per 1M (PRICE_MAP 2026-08-07)
        self.assertEqual(estimate_cost_usd("gpt-5.6-terra", 1_000_000, 100_000), 4.5)

    def test_unpriced_model_is_none_not_zero(self) -> None:
        self.assertIsNone(estimate_cost_usd("gpt-5.6-sol-experimental", 1000, 1000))
        self.assertIsNone(estimate_cost_usd(None, 1000, 1000))

    def test_fully_unmetered_cell_is_none(self) -> None:
        self.assertIsNone(estimate_cost_usd("gpt-5.5", None, None))

    def test_partially_metered_cell_prices_known_tokens(self) -> None:
        self.assertEqual(estimate_cost_usd("gpt-5.5", 2_000_000, None), 2.5)


class CellValidationTest(unittest.TestCase):
    def valid_row(self) -> list:
        return ["2026-08-07", RUNTIME_A, "codex", "gpt-5.5", "company", 4, 100, 50, 1]

    def test_valid_row_becomes_cell_with_cost(self) -> None:
        cell = ModelUsageRollup._cell_of(self.valid_row())
        assert cell is not None
        self.assertEqual(cell["requests"], 4)
        self.assertEqual(cell["unmetered_requests"], 1)
        self.assertAlmostEqual(cell["est_cost_usd"], 0.0006)

    def test_bad_runtime_id_is_dropped(self) -> None:
        row = self.valid_row()
        row[1] = "unknown"
        self.assertIsNone(ModelUsageRollup._cell_of(row))

    def test_bad_day_source_and_counts_are_dropped(self) -> None:
        for index, value in ((0, "2026-8-7"), (4, "stolen"), (5, 0), (5, "9")):
            row = self.valid_row()
            row[index] = value
            self.assertIsNone(ModelUsageRollup._cell_of(row))

    def test_null_model_is_kept_with_null_cost(self) -> None:
        row = self.valid_row()
        row[3] = None
        cell = ModelUsageRollup._cell_of(row)
        assert cell is not None
        self.assertIsNone(cell["model"])
        self.assertIsNone(cell["est_cost_usd"])


class RollupCollectTest(unittest.TestCase):
    """End-to-end over the real aggregation SQL, run against a real ledger."""

    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.ledger = str(Path(self.directory.name) / "ledger.db")
        connection = sqlite3.connect(self.ledger)
        connection.execute(
            "CREATE TABLE model_usage ("
            " id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, runtime_id TEXT,"
            " workspace_mode TEXT, provider TEXT, model TEXT,"
            " prompt_tokens INTEGER, completion_tokens INTEGER,"
            " latency_ms INTEGER, status INTEGER, source TEXT)"
        )
        now = time.time()
        rows = [
            # Two metered calls + one unparseable call, same day/model.
            (now - 60, RUNTIME_A, "company", "codex", "gpt-5.5", 100, 10, 900, 200, "company"),
            (now - 50, RUNTIME_A, "company", "codex", "gpt-5.5", 200, 20, 800, 200, "company"),
            (now - 40, RUNTIME_A, "company", "codex", None, None, None, 100, 502, "company"),
            # A different runtime, personal-source traffic.
            (now - 30, RUNTIME_B, "personal", "openai", "gpt-5.6-mini", 50, 5, 400, 200, "personal"),
            # Ancient row: outside the recompute window AND past retention.
            (now - 46 * 86400, RUNTIME_A, "company", "codex", "gpt-5.5", 1, 1, 10, 200, "company"),
        ]
        connection.executemany(
            "INSERT INTO model_usage (ts, runtime_id, workspace_mode, provider, model,"
            " prompt_tokens, completion_tokens, latency_ms, status, source)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        connection.commit()
        connection.close()

    def tearDown(self) -> None:
        self.directory.cleanup()

    def rollup(self) -> ModelUsageRollup:
        environment = {
            "MODEL_USAGE_GATEWAY_CONTAINER": "hermes-model-gateway",
            "MODEL_USAGE_LEDGER_PATH": self.ledger,
        }
        with mock.patch.dict(os.environ, environment, clear=False):
            return ModelUsageRollup(clock=lambda: 0.0, runner=local_runner(self.ledger))

    def test_aggregates_by_day_runtime_model_and_source(self) -> None:
        cells = self.rollup().collect()
        by_key = {
            (cell["runtime_id"], cell["model"], cell["source"]): cell for cell in cells
        }
        metered = by_key[(RUNTIME_A, "gpt-5.5", "company")]
        self.assertEqual(metered["requests"], 2)
        self.assertEqual(metered["prompt_tokens"], 300)
        self.assertEqual(metered["completion_tokens"], 30)
        self.assertEqual(metered["unmetered_requests"], 0)
        self.assertAlmostEqual(metered["est_cost_usd"], 0.0007)
        unparsed = by_key[(RUNTIME_A, None, "company")]
        self.assertEqual(unparsed["requests"], 1)
        self.assertEqual(unparsed["unmetered_requests"], 1)
        self.assertIsNone(unparsed["est_cost_usd"])
        personal = by_key[(RUNTIME_B, "gpt-5.6-mini", "personal")]
        self.assertEqual(personal["source"], "personal")
        # The ancient row is outside the 35-day recompute window.
        self.assertEqual(len(cells), 3)

    def test_rollup_prunes_ledger_past_retention(self) -> None:
        self.rollup().collect()
        with sqlite3.connect(self.ledger) as verify:
            remaining = verify.execute("SELECT COUNT(*) FROM model_usage").fetchone()[0]
        self.assertEqual(remaining, 4)

    def test_run_upserts_cells_and_survives_one_failure(self) -> None:
        rollup = self.rollup()
        bridge = FakeBridge(fail_on={"gpt-5.6-mini"})
        upserted = rollup.run(bridge)
        self.assertEqual(upserted, 2)
        tables = {call[0] for call in bridge.calls}
        self.assertEqual(tables, {"rpc/record_model_usage_rollup"})
        payload = bridge.calls[0][1]
        self.assertEqual(
            sorted(payload),
            [
                "target_completion_tokens", "target_day", "target_est_cost_usd",
                "target_model", "target_prompt_tokens", "target_provider",
                "target_requests", "target_runtime_id", "target_source",
                "target_unmetered_requests",
            ],
        )


class PartialDayOverwriteRegressionTest(unittest.TestCase):
    """L3: a rolling `now - window*86400` cutoff (instead of a calendar-day
    boundary) lets the hourly window creep into part of a THIRD calendar
    day, and because record_model_usage_rollup is an absolute-replacement
    upsert, silently overwrites that day's already-complete total (written
    by the once-daily full pass) with a partial slice. The fixed,
    calendar-aligned cutoff must make the hourly pass leave days outside
    its true (window_days-1)-back window alone entirely, rather than
    writing a truncated version of them."""

    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.ledger = str(Path(self.directory.name) / "ledger.db")
        connection = sqlite3.connect(self.ledger)
        connection.execute(
            "CREATE TABLE model_usage ("
            " id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, runtime_id TEXT,"
            " workspace_mode TEXT, provider TEXT, model TEXT,"
            " prompt_tokens INTEGER, completion_tokens INTEGER,"
            " latency_ms INTEGER, status INTEGER, source TEXT)"
        )
        today = datetime.now(timezone.utc).date()
        target_date = today - timedelta(days=2)
        target_midnight = datetime(
            target_date.year, target_date.month, target_date.day, tzinfo=timezone.utc
        )
        self.target_day = target_date.isoformat()
        rows = [
            # Two calls spanning the WHOLE of `target_day` (today - 2): one
            # just after its midnight, one just before the next midnight.
            # A `now - 2*86400` rolling cutoff (HOURLY_ROLLUP_WINDOW_DAYS=2)
            # lands somewhere inside this exact 24h span for almost any
            # time of day the pass happens to run, excluding the early row
            # while keeping the late one — a partial "1 of 2" total.
            (target_midnight.timestamp() + 5, RUNTIME_A, "company", "codex", "gpt-5.5",
             10, 5, 100, 200, "company"),
            (target_midnight.timestamp() + 86_395, RUNTIME_A, "company", "codex", "gpt-5.5",
             20, 10, 100, 200, "company"),
        ]
        connection.executemany(
            "INSERT INTO model_usage (ts, runtime_id, workspace_mode, provider, model,"
            " prompt_tokens, completion_tokens, latency_ms, status, source)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        connection.commit()
        connection.close()

    def tearDown(self) -> None:
        self.directory.cleanup()

    def rollup(self) -> ModelUsageRollup:
        environment = {
            "MODEL_USAGE_GATEWAY_CONTAINER": "hermes-model-gateway",
            "MODEL_USAGE_LEDGER_PATH": self.ledger,
        }
        with mock.patch.dict(os.environ, environment, clear=False):
            return ModelUsageRollup(clock=lambda: 0.0, runner=local_runner(self.ledger))

    def test_hourly_window_never_writes_a_partial_slice_of_an_older_day(self) -> None:
        # The 2-day hourly pass must not touch a day two calendar days back
        # AT ALL — under the old rolling cutoff this would come back with
        # requests=1 (a partial slice of the true 2) instead of being
        # absent, and that partial total would get upserted over the
        # complete one the daily full pass had already written.
        hourly_cells = self.rollup().collect(
            window_days=model_usage_rollup.HOURLY_ROLLUP_WINDOW_DAYS
        )
        self.assertFalse(any(cell["day"] == self.target_day for cell in hourly_cells))

    def test_full_window_still_captures_the_complete_day(self) -> None:
        full_cells = self.rollup().collect(window_days=model_usage_rollup.ROLLUP_WINDOW_DAYS)
        matching = [cell for cell in full_cells if cell["day"] == self.target_day]
        self.assertEqual(len(matching), 1)
        self.assertEqual(matching[0]["requests"], 2)


class WindowSplitTest(unittest.TestCase):
    """EFF-12: hourly passes recompute a short trailing window; the full
    ROLLUP_WINDOW_DAYS is recomputed only once a day."""

    def rollup(self, moment: list[float], captured: list[str]) -> ModelUsageRollup:
        def runner(command, **kwargs):
            captured.append(command[-1])
            return FakeCompleted(0, "[]")

        with mock.patch.dict(
            os.environ, {"MODEL_USAGE_GATEWAY_CONTAINER": "hermes-model-gateway"}, clear=True
        ):
            return ModelUsageRollup(clock=lambda: moment[0], runner=runner)

    def test_first_pass_is_full_window(self) -> None:
        moment = [0.0]
        captured: list[str] = []
        rollup = self.rollup(moment, captured)
        rollup.run(FakeBridge())
        offset = model_usage_rollup.ROLLUP_WINDOW_DAYS - 1
        self.assertIn(f"'-{offset} days'", captured[-1])

    def test_hourly_pass_before_the_daily_due_time_uses_the_short_window(self) -> None:
        moment = [0.0]
        captured: list[str] = []
        rollup = self.rollup(moment, captured)
        rollup.run(FakeBridge())  # first pass: full, also sets _next_full_run
        moment[0] = model_usage_rollup.ROLLUP_INTERVAL_SECONDS + 1
        rollup.run(FakeBridge())
        hourly_offset = model_usage_rollup.HOURLY_ROLLUP_WINDOW_DAYS - 1
        full_offset = model_usage_rollup.ROLLUP_WINDOW_DAYS - 1
        self.assertIn(f"'-{hourly_offset} days'", captured[-1])
        self.assertNotIn(f"'-{full_offset} days'", captured[-1])

    def test_pass_after_the_daily_interval_is_full_window_again(self) -> None:
        moment = [0.0]
        captured: list[str] = []
        rollup = self.rollup(moment, captured)
        rollup.run(FakeBridge())
        moment[0] = model_usage_rollup.DAILY_ROLLUP_INTERVAL_SECONDS + 1
        rollup.run(FakeBridge())
        offset = model_usage_rollup.ROLLUP_WINDOW_DAYS - 1
        self.assertIn(f"'-{offset} days'", captured[-1])

    def test_budget_check_runs_only_on_the_full_window_pass(self) -> None:
        moment = [0.0]
        captured: list[str] = []
        environment = {
            "MODEL_USAGE_GATEWAY_CONTAINER": "hermes-model-gateway",
            "MODEL_BUDGET_USD": "100",
        }

        def runner(command, **kwargs):
            captured.append(command[-1])
            return FakeCompleted(0, "[]")

        with mock.patch.dict(os.environ, environment, clear=True):
            rollup = ModelUsageRollup(clock=lambda: moment[0], runner=runner)
        with mock.patch.object(rollup, "_check_budget") as check_budget:
            rollup.run(FakeBridge())  # first pass: full window
            self.assertEqual(check_budget.call_count, 1)
            moment[0] = model_usage_rollup.ROLLUP_INTERVAL_SECONDS + 1
            rollup.run(FakeBridge())  # hourly-only pass: month-to-date would undercount
            self.assertEqual(check_budget.call_count, 1)
            moment[0] = model_usage_rollup.DAILY_ROLLUP_INTERVAL_SECONDS + 1
            rollup.run(FakeBridge())  # full window again
            self.assertEqual(check_budget.call_count, 2)


class GatingAndBudgetTest(unittest.TestCase):
    def test_unconfigured_without_container_env(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=True):
            rollup = ModelUsageRollup(clock=lambda: 100.0)
        self.assertFalse(rollup.configured)
        self.assertFalse(rollup.due())

    def test_due_respects_hourly_interval(self) -> None:
        moment = [0.0]
        with mock.patch.dict(
            os.environ, {"MODEL_USAGE_GATEWAY_CONTAINER": "hermes-model-gateway"}, clear=True
        ):
            rollup = ModelUsageRollup(
                clock=lambda: moment[0],
                runner=lambda *a, **k: FakeCompleted(0, "[]"),
            )
        self.assertTrue(rollup.due())
        rollup.run(FakeBridge())
        self.assertFalse(rollup.due())
        moment[0] = model_usage_rollup.ROLLUP_INTERVAL_SECONDS + 1
        self.assertTrue(rollup.due())

    def budget_rollup(self, budget: str) -> ModelUsageRollup:
        environment = {
            "MODEL_USAGE_GATEWAY_CONTAINER": "hermes-model-gateway",
            "MODEL_BUDGET_USD": budget,
        }
        with mock.patch.dict(os.environ, environment, clear=True):
            return ModelUsageRollup(clock=lambda: 0.0)

    def cells(self, cost: float) -> list[dict]:
        month = time.strftime("%Y-%m", time.gmtime())
        return [{
            "day": f"{month}-01", "runtime_id": RUNTIME_A, "provider": "codex",
            "model": "gpt-5.5", "source": "company", "requests": 1,
            "prompt_tokens": 1, "completion_tokens": 1, "unmetered_requests": 0,
            "est_cost_usd": cost,
        }]

    def test_budget_alert_fires_once_per_month_at_80(self) -> None:
        rollup = self.budget_rollup("100")
        notices: list[tuple[str, str]] = []
        with mock.patch(
            "hermes_runtime_worker.ops_notify",
            side_effect=lambda code, detail: notices.append((code, detail)),
        ):
            rollup._check_budget(self.cells(85.0))
            rollup._check_budget(self.cells(86.0))
        self.assertEqual(len(notices), 1)
        self.assertEqual(notices[0][0], "model_budget_80")
        self.assertIn("80% of budget", notices[0][1])

    def test_budget_alert_escalates_to_100(self) -> None:
        rollup = self.budget_rollup("100")
        notices: list[str] = []
        with mock.patch(
            "hermes_runtime_worker.ops_notify",
            side_effect=lambda code, detail: notices.append(code),
        ):
            rollup._check_budget(self.cells(85.0))
            rollup._check_budget(self.cells(105.0))
        self.assertEqual(notices, ["model_budget_80", "model_budget_100"])

    def test_personal_source_spend_never_counts_toward_budget(self) -> None:
        rollup = self.budget_rollup("100")
        cells = self.cells(500.0)
        cells[0]["source"] = "personal"
        with mock.patch("hermes_runtime_worker.ops_notify") as notify:
            rollup._check_budget(cells)
        notify.assert_not_called()

    def test_no_budget_env_means_no_alerts(self) -> None:
        rollup = self.budget_rollup("")
        self.assertIsNone(rollup.budget_usd)
        rollup._check_budget(self.cells(10_000.0))


if __name__ == "__main__":
    unittest.main()
