import assert from "node:assert/strict";
import test from "node:test";
import { parseRuntimeRunStatusSnapshot } from "./runtime-run-status.ts";

test("session run status requires explicit tool-effect evidence", () => {
  assert.throws(() => parseRuntimeRunStatusSnapshot({ status: "cancelled" }), /tool activity/i);
  assert.deepEqual(parseRuntimeRunStatusSnapshot({
    persisted_message_id: null,
    status: "cancelled",
    tool_activity: false,
  }), {
    persistedMessageId: null,
    status: "cancelled",
    toolActivity: false,
  });
  assert.deepEqual(parseRuntimeRunStatusSnapshot({
    status: "cancelled",
    tool_activity: true,
  }), {
    persistedMessageId: null,
    status: "cancelled",
    toolActivity: true,
  });
});

test("finalizing is an active session run state, not a protocol error", () => {
  assert.deepEqual(parseRuntimeRunStatusSnapshot({
    output: "draft terminal output",
    persisted_message_id: null,
    status: "finalizing",
    tool_activity: true,
  }), {
    output: "draft terminal output",
    persistedMessageId: null,
    status: "finalizing",
    toolActivity: true,
  });
  assert.throws(() => parseRuntimeRunStatusSnapshot({
    status: "mystery",
    tool_activity: false,
  }), /invalid run status/i);
});
