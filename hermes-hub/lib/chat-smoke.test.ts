import assert from "node:assert/strict";
import { test } from "node:test";

import { isSmokeConversationId } from "./chat-smoke.ts";

test("smoke conversation ids are hidden", () => {
  assert.equal(isSmokeConversationId("hub-smoke-company"), true);
  assert.equal(isSmokeConversationId("hub-smoke-personal"), true);
});

test("real conversation ids are shown", () => {
  assert.equal(isSmokeConversationId("a2fc3d776d0"), false);
  assert.equal(isSmokeConversationId("agent-setup-abc"), false);
  assert.equal(isSmokeConversationId("hub-smokey"), false);
});
