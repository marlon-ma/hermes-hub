import assert from "node:assert/strict";
import test from "node:test";
import { browserSessionStatusAfter } from "./browser-session-controls.ts";
test("Pause leaves the session in the resumable paused state", () => {
  assert.equal(browserSessionStatusAfter("pause"), "paused");
  assert.equal(browserSessionStatusAfter("resume"), "running");
  assert.equal(browserSessionStatusAfter("takeover"), "takeover");
  assert.equal(browserSessionStatusAfter("cancel"), "cancelled");
});
