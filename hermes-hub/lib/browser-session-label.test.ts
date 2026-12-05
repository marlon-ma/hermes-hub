import assert from "node:assert/strict";
import test from "node:test";
import { browserSessionLabelError } from "./browser-session-label.ts";

test("session labels require content and report their own 160 character limit", () => {
  assert.equal(browserSessionLabelError("research"), null);
  assert.equal(browserSessionLabelError("a".repeat(160)), null);
  assert.equal(browserSessionLabelError("a".repeat(161)), "Session label must be 160 characters or fewer.");
  assert.equal(browserSessionLabelError(" \n "), "Enter a session label.");
});
