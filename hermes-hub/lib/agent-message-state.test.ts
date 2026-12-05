import assert from "node:assert/strict";
import test from "node:test";
import { agentMessageState } from "./agent-message-state.ts";

test("completed agent exchanges without a text reply never appear queued or keep polling", () => {
  assert.deepEqual(agentMessageState("succeeded"), { pending: false, label: "Completed without a text reply." });
  assert.equal(agentMessageState("failed").pending, false);
  assert.equal(agentMessageState("queued").pending, true);
  assert.equal(agentMessageState("running").pending, true);
});
