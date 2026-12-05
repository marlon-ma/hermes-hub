"""S7 (20260807 integration review): startup stagger + per-iteration budget.

Every periodic hermes_runtime_worker.py's main() constructs used to seed its
"next due" timer at 0.0, so all ~10 of them came due together on the very
first loop iteration — before the 1s chat-job claim at the bottom of the loop
ever ran once. With real per-container docker-exec/network timeouts that is
roughly a 40-minute floor before the first chat job is claimed after every
worker restart, and because every one fired at exactly t=0, the daily ones
also stayed phase-locked to "whenever the worker last restarted".

This covers the two independent fixes: `stagger_startup_periodics` (giving
each periodic a distinct, deterministic initial offset, jittered for the
daily ones) and `HeavyPeriodicBudget` (at most one heavy periodic actually
runs per main() loop iteration, so even if two land on the same tick in
steady state, the chat-job claim is never starved).
"""

from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_stagger_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)


class FakeClock:
    """A controllable clock: starts at `now`, advances only when told to."""

    def __init__(self, now: float = 1_000_000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


class StaggerNextRunTest(unittest.TestCase):
    def test_defers_an_absolute_next_run_timer(self) -> None:
        clock = FakeClock()

        class Fake:
            def __init__(self) -> None:
                self._clock = clock
                self._next_run = 0.0

        obj = Fake()
        WORKER._stagger_next_run(obj, "_next_run", 30.0)
        self.assertEqual(obj._next_run, clock.now + 30.0)
        # Not due yet immediately after staggering...
        self.assertFalse(clock() >= obj._next_run)
        # ...but is due once the offset has elapsed.
        clock.now += 30.0
        self.assertTrue(clock() >= obj._next_run)

    def test_falls_back_to_monotonic_when_object_has_no_clock(self) -> None:
        class Fake:
            def __init__(self) -> None:
                self._next_run = 0.0

        obj = Fake()
        before = WORKER.time.monotonic()
        WORKER._stagger_next_run(obj, "_next_run", 5.0)
        self.assertGreaterEqual(obj._next_run, before + 5.0)


class StaggerElapsedTest(unittest.TestCase):
    def test_defers_an_elapsed_since_last_run_timer(self) -> None:
        clock = FakeClock()

        class Fake:
            def __init__(self) -> None:
                self._monotonic = clock
                self._last_sync = 0.0

        obj = Fake()
        interval = 300.0
        offset = 20.0
        WORKER._stagger_elapsed(obj, "_last_sync", interval, offset)
        # due() semantics: clock() - _last_sync >= interval
        self.assertLess(clock() - obj._last_sync, interval)
        clock.now += offset
        self.assertGreaterEqual(clock() - obj._last_sync, interval)

    def test_offset_of_zero_matches_the_original_always_due_default(self) -> None:
        # The original hardcoded default (_last_sync = 0.0) made a fresh
        # instance immediately due — existing unit tests across the codebase
        # rely on exactly that. offset_seconds=0.0 must reproduce it.
        clock = FakeClock()

        class Fake:
            def __init__(self) -> None:
                self._monotonic = clock
                self._last_sync = 0.0

        obj = Fake()
        WORKER._stagger_elapsed(obj, "_last_sync", 300.0, 0.0)
        self.assertGreaterEqual(clock() - obj._last_sync, 300.0)


class StaggerStartupPeriodicsTest(unittest.TestCase):
    def _build(self, clock: FakeClock) -> dict:
        return {
            "personal_ops": WORKER.PersonalOps(clock=clock),
            "trigger_relay": WORKER.TriggerFireRelay(clock=clock),
            "personal_notifier": WORKER.PersonalNotifier(clock=clock, monotonic=clock),
            "learning_proposals": WORKER.LearningProposalSync(clock=clock),
            "personal_mirror": WORKER.PersonalMirror(clock=clock),
            "bootstrap_miner": WORKER.BrainBootstrapMiner(clock=clock),
            "model_usage": WORKER.ModelUsageRollup(clock=clock),
            "company_base": WORKER.CompanyBaseRefresher(clock=clock),
            "insights_sync": WORKER.RuntimeInsightsSync(clock=clock),
        }

    def test_nothing_is_due_immediately_after_staggering(self) -> None:
        clock = FakeClock()
        objs = self._build(clock)
        with mock.patch.object(WORKER.time, "monotonic", clock):
            WORKER.stagger_startup_periodics(**objs, rand=_ZeroJitter())
            self.assertFalse(objs["personal_ops"].due())
            self.assertFalse(objs["trigger_relay"].due())
            self.assertFalse(objs["personal_notifier"].due())
            self.assertFalse(objs["learning_proposals"].due())
            self.assertFalse(objs["personal_mirror"].due())
            self.assertFalse(objs["bootstrap_miner"].due())
            self.assertFalse(objs["insights_sync"].due())
            # model_usage.due() also requires .configured; unset by default,
            # so assert the underlying timer instead of due() itself.
            self.assertGreater(objs["model_usage"]._next_run, clock.now)
            self.assertGreater(objs["company_base"]._next_run, clock.now)

    def test_offsets_are_distinct_and_none_are_zero(self) -> None:
        clock = FakeClock()
        objs = self._build(clock)
        with mock.patch.object(WORKER.time, "monotonic", clock):
            WORKER.stagger_startup_periodics(**objs, rand=_ZeroJitter())
        offsets = [
            objs["personal_ops"]._next_claim - clock.now,
            objs["trigger_relay"]._next_claim - clock.now,
            objs["learning_proposals"]._next_run - clock.now,
            objs["personal_mirror"]._next_fast - clock.now,
            objs["bootstrap_miner"]._next_collect - clock.now,
            objs["model_usage"]._next_run - clock.now,
            objs["company_base"]._next_run - clock.now,
            objs["insights_sync"]._next_run - clock.now,
        ]
        self.assertTrue(all(offset > 0 for offset in offsets), offsets)
        self.assertEqual(len(offsets), len(set(offsets)), offsets)

    def test_daily_periodics_get_jitter_on_top_of_the_base_offset(self) -> None:
        clock = FakeClock()
        objs_no_jitter = self._build(clock)
        WORKER.stagger_startup_periodics(**objs_no_jitter, rand=_ZeroJitter())

        clock2 = FakeClock()
        objs_jittered = self._build(clock2)
        WORKER.stagger_startup_periodics(**objs_jittered, rand=_FixedJitter(50.0))

        self.assertGreater(
            objs_jittered["company_base"]._next_run - clock2.now,
            objs_no_jitter["company_base"]._next_run - clock.now,
        )
        self.assertGreater(
            objs_jittered["insights_sync"]._next_run - clock2.now,
            objs_no_jitter["insights_sync"]._next_run - clock.now,
        )


class _ZeroJitter:
    @staticmethod
    def uniform(_low: float, _high: float) -> float:
        return 0.0


class _FixedJitter:
    def __init__(self, value: float) -> None:
        self._value = value

    def uniform(self, _low: float, _high: float) -> float:
        return self._value


class HeavyPeriodicBudgetTest(unittest.TestCase):
    def test_open_until_spent_then_closed_for_the_rest_of_the_iteration(self) -> None:
        budget = WORKER.HeavyPeriodicBudget()
        self.assertTrue(budget.open())
        budget.spend()
        self.assertFalse(budget.open())
        # A second spend does not reopen it.
        budget.spend()
        self.assertFalse(budget.open())

    def test_a_fresh_budget_each_iteration_reopens_the_slot(self) -> None:
        first = WORKER.HeavyPeriodicBudget()
        first.spend()
        self.assertFalse(first.open())
        second = WORKER.HeavyPeriodicBudget()
        self.assertTrue(second.open())

    def test_simulated_iteration_runs_at_most_one_of_several_due_periodics(self) -> None:
        # Mirrors the exact shape used in main(): a chain of
        # `if budget.open() and X.due(): ...; budget.spend()` checks. With
        # every candidate simultaneously due, only the first one must run.
        ran: list[str] = []
        budget = WORKER.HeavyPeriodicBudget()
        candidates = ["cron", "kanban", "notifier", "model_usage", "insights"]
        for name in candidates:
            if budget.open() and True:  # every candidate is "due"
                ran.append(name)
                budget.spend()
        self.assertEqual(ran, ["cron"])


if __name__ == "__main__":
    unittest.main()
