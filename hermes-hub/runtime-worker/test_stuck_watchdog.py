"""Tests for the stuck-task watchdog (auto-reclaim / auto-block)."""

from __future__ import annotations

import unittest

from hermes_runtime_worker import KanbanSync


class StuckDecisionTest(unittest.TestCase):
    def test_fresh_heartbeat_is_not_stuck(self):
        now = 1_000_000
        stuck, age = KanbanSync.stuck_decision(now - 60, now, 15 * 60)
        self.assertFalse(stuck)
        self.assertEqual(age, 60)

    def test_heartbeat_older_than_threshold_is_stuck(self):
        now = 1_000_000
        stuck, age = KanbanSync.stuck_decision(now - 16 * 60, now, 15 * 60)
        self.assertTrue(stuck)
        self.assertEqual(age, 960)

    def test_exactly_at_threshold_is_stuck(self):
        now = 1_000_000
        stuck, _ = KanbanSync.stuck_decision(now - 15 * 60, now, 15 * 60)
        self.assertTrue(stuck)

    def test_missing_heartbeat_is_stuck(self):
        stuck, age = KanbanSync.stuck_decision(None, 1_000_000, 15 * 60)
        self.assertTrue(stuck)
        self.assertIsNone(age)

    def test_unparseable_heartbeat_is_stuck(self):
        stuck, age = KanbanSync.stuck_decision("not-a-number", 1_000_000, 15 * 60)
        self.assertTrue(stuck)
        self.assertIsNone(age)

    def test_stuck_action_reclaims_then_blocks(self):
        self.assertEqual(KanbanSync.stuck_action(1, 2), "reclaim")
        self.assertEqual(KanbanSync.stuck_action(2, 2), "block")
        self.assertEqual(KanbanSync.stuck_action(3, 2), "block")


class WatchdogDueTest(unittest.TestCase):
    def test_due_immediately_then_not_until_interval_passes(self):
        clock = {"now": 0.0}
        sync = KanbanSync(clock=lambda: clock["now"])
        self.assertTrue(sync.watchdog_due())
        self.assertFalse(sync.watchdog_due())
        clock["now"] = sync.WATCHDOG_INTERVAL_SECONDS - 1
        self.assertFalse(sync.watchdog_due())
        clock["now"] = sync.WATCHDOG_INTERVAL_SECONDS
        self.assertTrue(sync.watchdog_due())


if __name__ == "__main__":
    unittest.main()
