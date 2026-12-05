import assert from "node:assert/strict";
import test from "node:test";
import { boardFreshness } from "./board-freshness.ts";
const now = Date.parse("2026-09-20T04:00:00Z");
test("a connected stream cannot make an old or missing snapshot live", () => {
  assert.equal(boardFreshness("2026-09-20T03:56:00Z", "live", now), "delayed");
  assert.equal(boardFreshness(null, "live", now), "connecting");
  assert.equal(boardFreshness("invalid", "live", now), "connecting");
});
test("only a fresh snapshot and a working connection are live", () => {
  assert.equal(boardFreshness("2026-09-20T03:59:45Z", "live", now), "live");
  assert.equal(boardFreshness("2026-09-20T03:59:45Z", "off", now), "disconnected");
  assert.equal(boardFreshness("2026-09-20T03:59:45Z", "connecting", now), "connecting");
  assert.equal(boardFreshness("2026-09-20T04:20:00Z", "live", now), "delayed");
});
