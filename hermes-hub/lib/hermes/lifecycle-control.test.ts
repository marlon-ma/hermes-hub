import assert from "node:assert/strict";
import test from "node:test";
import { allowedLifecycleActions, parseLifecycleControl } from "./lifecycle-control.ts";

test("lifecycle control accepts only the allowlisted actions", () => {
  assert.deepEqual(parseLifecycleControl({ action: "pause" }), { action: "pause" });
  assert.deepEqual(parseLifecycleControl({ action: "resume" }), { action: "resume" });
  assert.deepEqual(parseLifecycleControl({ action: "archive" }), { action: "archive" });
  assert.deepEqual(parseLifecycleControl({ action: "delete" }), { action: "delete" });
  assert.equal(parseLifecycleControl({ action: "purge" }), null);
  assert.equal(parseLifecycleControl({ action: ["pause"] }), null);
});

test("delete is only reachable from Retired, and Retired can come back", () => {
  assert.deepEqual(allowedLifecycleActions("active"), ["pause", "archive"]);
  assert.deepEqual(allowedLifecycleActions("paused"), ["resume", "archive"]);
  assert.deepEqual(allowedLifecycleActions("archived"), ["resume", "delete"]);
  assert.deepEqual(allowedLifecycleActions("provisioning"), []);
});
