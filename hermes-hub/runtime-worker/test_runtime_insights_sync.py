from __future__ import annotations

import json
import unittest
from datetime import UTC, datetime, timedelta

from runtime_insights_sync import RuntimeInsightsSync, day_cost_status, window_cutoff_epoch


RUNTIME_A = "11111111-2222-3333-4444-555555555555"


class FakeTarget:
    def __init__(self, runtime_id: str, container_ref: str | None) -> None:
        self.runtime_id = runtime_id
        self.container_ref = container_ref


class FakeCompleted:
    def __init__(self, returncode: int = 0, stdout: str = "") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = ""


class FakeBridge:
    def __init__(self, fail_days: set[str] | None = None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.fail_days = fail_days or set()

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        if payload and payload.get("target_day") in self.fail_days:
            raise RuntimeError("boom")
        self.calls.append((table, payload))
        return None


def report_runner(payload: dict):
    def runner(command, **kwargs):
        return FakeCompleted(0, json.dumps(payload))

    return runner


REPORT = {
    "daily": {
        "2026-08-06": {
            "turns": 759, "sessions": 12, "tokens_in": 2_880_811,
            "tokens_out": 198_887, "cost": 0.0, "statuses": ["included", "included"],
        },
        "2026-08-07": {
            "turns": 624, "sessions": 9, "tokens_in": 2_547_688,
            "tokens_out": 162_968, "cost": 1.23456, "statuses": ["estimated"],
        },
        "not-a-day": {"turns": 1, "sessions": 1, "tokens_in": 1, "tokens_out": 1},
    },
    "top_tools": [
        {"name": "terminal", "count": 650},
        {"name": "web_search", "count": 400},
        {"name": 7, "count": 1},
    ],
    "model_breakdown": [
        {"model": "gpt-5.6-terra", "tokens": 64_091_174, "share": 0.96, "cost_status": "included"},
        {"model": "gpt-5.5", "tokens": 2_000_000, "share": 0.04, "cost_status": "bogus"},
    ],
}


class WindowCutoffTest(unittest.TestCase):
    """L4: the trailing-window cutoff must land on a UTC calendar-day
    boundary, not `now - window_days*86400`. A rolling clock-time cutoff
    sweeps *through* the oldest day in the window as the pass's
    time-of-day drifts, so that day's LAST pass inside the window (the one
    right before it rolls out and is never recomputed again) can capture a
    partial slice — and since upsert_runtime_usage_daily is an
    absolute-replacement upsert, that permanently truncates the day."""

    def test_cutoff_is_exact_utc_midnight(self) -> None:
        cutoff = window_cutoff_epoch(8, now=1_800_000_000.0)  # 2027-01-15T08:00:00Z
        moment = datetime.fromtimestamp(cutoff, UTC)
        self.assertEqual((moment.hour, moment.minute, moment.second), (0, 0, 0))

    def test_cutoff_lands_on_today_minus_window_minus_one_days(self) -> None:
        now = 1_800_000_000.0  # 2027-01-15T08:00:00Z
        today = datetime.fromtimestamp(now, UTC).date()
        cutoff = window_cutoff_epoch(8, now=now)
        self.assertEqual(datetime.fromtimestamp(cutoff, UTC).date(), today - timedelta(days=7))

    def test_a_rolling_cutoff_would_have_split_the_oldest_day_but_this_does_not(self) -> None:
        # The old, buggy formula: now - window_days*86400. For the same
        # `now`, that lands mid-day on the oldest day whenever the pass
        # doesn't happen to run at exactly UTC midnight — reproducing the
        # exact partial-day-slice failure mode this fix closes.
        now = 1_800_000_000.0  # 08:00:00 UTC — nowhere near a day boundary
        window_days = 8
        old_rolling_cutoff = now - window_days * 86400
        old_moment = datetime.fromtimestamp(old_rolling_cutoff, UTC)
        self.assertNotEqual((old_moment.hour, old_moment.minute, old_moment.second), (0, 0, 0))
        fixed_cutoff = window_cutoff_epoch(window_days, now=now)
        fixed_moment = datetime.fromtimestamp(fixed_cutoff, UTC)
        self.assertEqual((fixed_moment.hour, fixed_moment.minute, fixed_moment.second), (0, 0, 0))
        # The old rolling cutoff always reaches strictly further into the
        # past (it bleeds into a (window_days + 1)th calendar day whenever
        # the pass doesn't run at exactly UTC midnight) than the fixed,
        # calendar-aligned one — that extra reach is exactly the partial
        # slice of the oldest day that used to get captured and then
        # permanently baked in by the absolute-replacement upsert.
        self.assertGreater(fixed_cutoff, old_rolling_cutoff)


class DayCostStatusTest(unittest.TestCase):
    def test_all_included_stays_included(self) -> None:
        self.assertEqual(day_cost_status(["included", "included"]), "included")

    def test_any_priced_status_reads_estimated(self) -> None:
        self.assertEqual(day_cost_status(["included", "estimated"]), "estimated")
        self.assertEqual(day_cost_status(["estimated", "unknown"]), "estimated")

    def test_unknown_only_and_empty(self) -> None:
        self.assertEqual(day_cost_status(["unknown"]), "unknown")
        self.assertIsNone(day_cost_status([]))
        self.assertIsNone(day_cost_status([None, 3]))


class SyncTargetTest(unittest.TestCase):
    def sync(self, bridge: FakeBridge, payload: dict = REPORT) -> int:
        sync = RuntimeInsightsSync(clock=lambda: 0.0, runner=report_runner(payload))
        return sync.sync_target(bridge, FakeTarget(RUNTIME_A, "container-a"))

    def test_upserts_each_valid_day(self) -> None:
        bridge = FakeBridge()
        self.assertEqual(self.sync(bridge), 2)
        days = [payload["target_day"] for _table, payload in bridge.calls]
        self.assertEqual(days, ["2026-08-06", "2026-08-07"])
        self.assertEqual({table for table, _ in bridge.calls}, {"rpc/upsert_runtime_usage_daily"})

    def test_snapshots_ride_only_the_latest_day(self) -> None:
        bridge = FakeBridge()
        self.sync(bridge)
        by_day = {payload["target_day"]: payload for _table, payload in bridge.calls}
        self.assertIsNone(by_day["2026-08-06"]["target_top_tools"])
        self.assertIsNone(by_day["2026-08-06"]["target_model_breakdown"])
        tools = by_day["2026-08-07"]["target_top_tools"]
        # The malformed tool entry (numeric name) is dropped.
        self.assertEqual(
            tools,
            [{"name": "terminal", "count": 650}, {"name": "web_search", "count": 400}],
        )
        models = by_day["2026-08-07"]["target_model_breakdown"]
        self.assertEqual(models[0]["model"], "gpt-5.6-terra")
        self.assertEqual(models[0]["cost_status"], "included")
        # An unrecognized cost_status is nulled, not forwarded.
        self.assertIsNone(models[1]["cost_status"])

    def test_day_rows_carry_cost_status_and_rounded_cost(self) -> None:
        bridge = FakeBridge()
        self.sync(bridge)
        by_day = {payload["target_day"]: payload for _table, payload in bridge.calls}
        self.assertEqual(by_day["2026-08-06"]["target_cost_status"], "included")
        self.assertEqual(by_day["2026-08-06"]["target_est_cost_usd"], 0.0)
        self.assertEqual(by_day["2026-08-07"]["target_cost_status"], "estimated")
        self.assertEqual(by_day["2026-08-07"]["target_est_cost_usd"], 1.2346)

    def test_one_failing_day_does_not_stop_the_rest(self) -> None:
        bridge = FakeBridge(fail_days={"2026-08-06"})
        self.assertEqual(self.sync(bridge), 1)

    def test_empty_report_upserts_nothing(self) -> None:
        bridge = FakeBridge()
        self.assertEqual(self.sync(bridge, {"daily": {}}), 0)
        self.assertEqual(bridge.calls, [])


class RunPassTest(unittest.TestCase):
    def test_skips_targets_without_container_and_survives_failures(self) -> None:
        calls: list[list[str]] = []

        def runner(command, **kwargs):
            calls.append(command)
            if command[-4] == "container-broken":
                return FakeCompleted(1, "")
            return FakeCompleted(0, json.dumps(REPORT))

        sync = RuntimeInsightsSync(clock=lambda: 0.0, runner=runner)
        bridge = FakeBridge()
        upserted = sync.run(bridge, [
            FakeTarget(RUNTIME_A, None),
            FakeTarget(RUNTIME_A, "container-broken"),
            FakeTarget(RUNTIME_A, "container-a"),
        ])
        self.assertEqual(upserted, 2)
        self.assertEqual(len(calls), 2)

    def test_exec_envelope_is_readonly_runtime_user(self) -> None:
        captured: list[list[str]] = []

        def runner(command, **kwargs):
            captured.append(command)
            return FakeCompleted(0, "{}")

        sync = RuntimeInsightsSync(clock=lambda: 0.0, runner=runner)
        sync.run(FakeBridge(), [FakeTarget(RUNTIME_A, "container-a")])
        command = captured[0]
        self.assertIn("--user", command)
        self.assertEqual(command[command.index("--user") + 1], "10000:10000")
        self.assertIn("mode=ro", command[-1])

    def test_due_respects_daily_interval(self) -> None:
        moment = [0.0]
        sync = RuntimeInsightsSync(
            clock=lambda: moment[0], runner=report_runner({"daily": {}})
        )
        self.assertTrue(sync.due())
        sync.run(FakeBridge(), [])
        self.assertFalse(sync.due())
        moment[0] = sync.interval + 1
        self.assertTrue(sync.due())


if __name__ == "__main__":
    unittest.main()
