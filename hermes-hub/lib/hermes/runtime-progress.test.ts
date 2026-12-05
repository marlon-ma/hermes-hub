import assert from "node:assert/strict";
import test from "node:test";
import { initialRuntimeProgress, reduceRuntimeProgress, runtimeProgressLabel } from "./runtime-progress.ts";

test("completing one parallel call preserves the other and its elapsed time", () => {
  let state = initialRuntimeProgress(0);
  state = reduceRuntimeProgress(state, "tool.started", { tool_name: "browser_execute", tool_call_id: "a", args: { action: "navigate", url: "https://example.com/private?token=secret" } }, 100);
  state = reduceRuntimeProgress(state, "tool.started", { tool_name: "browser_execute", tool_call_id: "b", args: { action: "extract" } }, 200);
  state = reduceRuntimeProgress(state, "tool.completed", { tool_name: "browser_execute", tool_call_id: "a" }, 500);
  // The real adapter follows completion with a browser action progress frame.
  state = reduceRuntimeProgress(state, "tool.progress", { tool_name: "browser_execute", tool_call_id: "a", phase: "completed", browser_action_id: "action-a" }, 501);
  assert.equal(state.calls.filter((call) => call.durationMs === undefined).length, 1);
  assert.equal(state.calls.find((call) => call.id === "a")?.durationMs, 400);
  assert.match(runtimeProgressLabel(state, 800), /Reading the page/);
  assert.doesNotMatch(JSON.stringify(state), /private|token|secret/);
});

test("duplicate call events and unmatched completions cannot clear or count another call", () => {
  let state = initialRuntimeProgress(0);
  const started = { tool_name: "browser_execute", tool_call_id: "a" };
  state = reduceRuntimeProgress(state, "tool.started", started, 10);
  state = reduceRuntimeProgress(state, "tool.started", started, 20);
  state = reduceRuntimeProgress(state, "tool.completed", { ...started, tool_call_id: "unknown" }, 30);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].durationMs, undefined);
});

test("only explicit model events label model waiting, including a 110 second wait", () => {
  let state = initialRuntimeProgress(0);
  assert.doesNotMatch(runtimeProgressLabel(state, 110_000), /model/);
  state = reduceRuntimeProgress(state, "model.started", { request_id: "request-1" }, 2_000);
  assert.equal(runtimeProgressLabel(state, 112_000), "Waiting for the model response · 110s");
  state = reduceRuntimeProgress(state, "assistant.delta", { delta: "hello" }, 113_000);
  assert.match(runtimeProgressLabel(state, 113_000), /Writing/);
});

test("browser progress uses only safe structured fields and counts action ids separately", () => {
  let state = initialRuntimeProgress(0);
  state = reduceRuntimeProgress(state, "browser.progress", { phase: "executing", action: "click", domain: "example.com", browser_action_id: "action-a", preview: "password=secret" }, 100);
  assert.equal(runtimeProgressLabel(state, 100), "Clicking a control · example.com");
  state = reduceRuntimeProgress(state, "browser.progress", { phase: "completed", browser_action_id: "action-a" }, 200);
  state = reduceRuntimeProgress(state, "browser.progress", { phase: "completed", browser_action_id: "action-a" }, 300);
  assert.equal(state.browserActions["action-a"], "completed");
  assert.equal(Object.keys(state.browserActions).length, 1);
  assert.doesNotMatch(JSON.stringify(state), /password|secret/);
});

test("unknown events retain progress; structured observation failure is visible", () => {
  let state = initialRuntimeProgress(0);
  assert.equal(reduceRuntimeProgress(state, "ping", {}, 100), state);
  state = reduceRuntimeProgress(state, "tool.progress", { phase: "observation_failed", tool_name: "browser_execute" }, 200);
  assert.equal(runtimeProgressLabel(state, 200), "Browser observation failed");
});
