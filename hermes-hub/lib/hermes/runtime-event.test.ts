import assert from "node:assert/strict";
import test from "node:test";
import { isRuntimeReplyTerminal, runtimeFailureMessage } from "./runtime-event.ts";

test("runtime failure helper treats transport and run failures consistently", () => {
  assert.equal(runtimeFailureMessage("error", { message: "provider failed" }, "fallback"), "provider failed");
  assert.equal(runtimeFailureMessage("run.failed", {}, "fallback"), "fallback");
  assert.equal(runtimeFailureMessage("run.cancelled", {}, "fallback"), "The runtime cancelled this run.");
  assert.equal(runtimeFailureMessage("assistant.completed", { message: "not an error" }, "fallback"), null);
});

test("partial deltas and clean EOF are not terminal reply proof", () => {
  assert.equal(isRuntimeReplyTerminal("assistant.delta"), false);
  assert.equal(isRuntimeReplyTerminal("run.completed"), false);
  assert.equal(isRuntimeReplyTerminal("assistant.completed"), true);
});
