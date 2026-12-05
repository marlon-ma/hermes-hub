import assert from "node:assert/strict";
import { test } from "node:test";

import { STALLED_AFTER_MS, stallState } from "./chat-stall.ts";

test("active below the stall threshold", () => {
  assert.equal(stallState(STALLED_AFTER_MS - 1), "active");
  assert.equal(stallState(0), "active");
});

test("stalled at and indefinitely after the threshold", () => {
  assert.equal(stallState(STALLED_AFTER_MS), "stalled");
  assert.equal(stallState(STALLED_AFTER_MS + 1), "stalled");
  assert.equal(stallState(30 * 60_000), "stalled");
});

test("custom thresholds are honored", () => {
  assert.equal(stallState(5_000, 10_000), "active");
  assert.equal(stallState(10_000, 10_000), "stalled");
  assert.equal(stallState(20_000, 10_000), "stalled");
});
