import assert from "node:assert/strict";
import test from "node:test";
import { describeConversationId, isOfficeConversation } from "./conversation-origin.ts";

test("describeConversationId labels office conversations with their agent", () => {
  // The adapter mints conversation ids "office-<agentId>" inside the
  // hub_<mode>_<hash>_<conversationId> scheme, e.g. session
  // "hub_company_abc123_office-hermes" → conversation "office-hermes".
  assert.deepEqual(describeConversationId("office-hermes"), {
    source: "office",
    sourceAgentId: "hermes",
  });
  // Roster slugs can contain hyphens; everything after "office-" is the agent.
  assert.deepEqual(describeConversationId("office-agent-2"), {
    source: "office",
    sourceAgentId: "agent-2",
  });
});

test("isOfficeConversation matches only well-formed office ids", () => {
  assert.equal(isOfficeConversation("office-hermes"), true);
  assert.equal(isOfficeConversation("office-"), false);
  assert.equal(isOfficeConversation("office"), false);
  assert.equal(isOfficeConversation("back-office-hermes"), false);
  assert.equal(isOfficeConversation("agent-setup-office"), false);
});

test("describeConversationId keeps the existing origins intact", () => {
  assert.deepEqual(describeConversationId("agent-setup-1723456789"), {
    source: "agent-setup",
  });
  assert.deepEqual(
    describeConversationId("agent-0f8fad5b-d9cb-469f-a165-70867728950e-1723456789"),
    {
      source: "agent",
      sourceAgentId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    },
  );
  // No recognized prefix — an ordinary dashboard chat.
  assert.deepEqual(describeConversationId("1723456789abc"), { source: "dashboard" });
  // "officer-..." must not read as an office id.
  assert.deepEqual(describeConversationId("officer-training"), { source: "dashboard" });
});
