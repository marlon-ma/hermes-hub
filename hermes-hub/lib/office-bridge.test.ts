import assert from "node:assert/strict";
import test from "node:test";
import {
  parseHubToOfficeMessage,
  parseOfficeToHubMessage,
} from "./office-bridge.ts";

const ORIGIN = "https://hub.example.com";

test("office→hub: open-chat carries at most a desk id — no route, workspace, or content", () => {
  const message = { v: 1, type: "hub:open-chat" };
  assert.deepEqual(parseOfficeToHubMessage({ origin: ORIGIN, data: message }, ORIGIN), message);
  assert.equal(parseOfficeToHubMessage({ origin: "https://other.example", data: message }, ORIGIN), null);
  for (const extra of [{ path: "/other" }, { message: "private text" }, { workspaceMode: "company" }, { files: [] }, { agentId: "saad", text: "hi" }]) {
    assert.equal(parseOfficeToHubMessage({ origin: ORIGIN, data: { ...message, ...extra } }, ORIGIN), null);
  }
  assert.deepEqual(
    parseOfficeToHubMessage({ origin: ORIGIN, data: { ...message, agentId: "support-triage" } }, ORIGIN),
    { v: 1, type: "hub:open-chat", agentId: "support-triage" },
  );
  for (const agentId of ["", 7, "x".repeat(300), null]) {
    assert.equal(parseOfficeToHubMessage({ origin: ORIGIN, data: { ...message, agentId } }, ORIGIN), null);
  }
});

test("hub→office: agent-activity may carry a short tool label and a bounded reply preview", () => {
  assert.deepEqual(
    parseHubToOfficeMessage(
      { origin: ORIGIN, data: { v: 1, type: "office:agent-activity", agentId: "saad", state: "working", tool: "web_search" } },
      ORIGIN,
    ),
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "working", tool: "web_search" },
  );
  assert.deepEqual(
    parseHubToOfficeMessage(
      { origin: ORIGIN, data: { v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", preview: "Done." } },
      ORIGIN,
    ),
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", preview: "Done." },
  );
  for (const data of [
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "working", tool: "x".repeat(65) },
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "working", tool: "line\nbreak" },
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", preview: "x".repeat(241) },
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "replied", text: "full transcript" },
  ]) {
    assert.equal(parseHubToOfficeMessage({ origin: ORIGIN, data }, ORIGIN), null);
  }
});

test("office→hub: open-path is pinned to the allowlisted hub routes", () => {
  for (const path of ["/skills", "/connections", "/tasks?task=t-1", "/agents/new", "/home"]) {
    assert.deepEqual(parseOfficeToHubMessage({ origin: ORIGIN, data: { v: 1, type: "hub:open-path", path } }, ORIGIN), { v: 1, type: "hub:open-path", path });
  }
  for (const path of ["/settings", "/skillsx", "//evil.example.com/skills", "https://evil.example.com/skills", "/skills extra", 7, undefined]) {
    assert.equal(parseOfficeToHubMessage({ origin: ORIGIN, data: { v: 1, type: "hub:open-path", path } }, ORIGIN), null);
  }
});

test("hub→office: chat-host is payload-free; agent-activity carries an id and a known state", () => {
  assert.deepEqual(
    parseHubToOfficeMessage({ origin: ORIGIN, data: { v: 1, type: "office:chat-host" } }, ORIGIN),
    { v: 1, type: "office:chat-host" },
  );
  assert.equal(
    parseHubToOfficeMessage({ origin: ORIGIN, data: { v: 1, type: "office:chat-host", url: "/x" } }, ORIGIN),
    null,
  );
  assert.deepEqual(
    parseHubToOfficeMessage(
      { origin: ORIGIN, data: { v: 1, type: "office:agent-activity", agentId: "saad", state: "working" } },
      ORIGIN,
    ),
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "working" },
  );
  for (const data of [
    { v: 1, type: "office:agent-activity", agentId: "saad" },
    { v: 1, type: "office:agent-activity", agentId: "saad", state: "dancing" },
    { v: 1, type: "office:agent-activity", state: "idle" },
    { v: 1, type: "office:agent-activity", agentId: "", state: "idle" },
  ]) {
    assert.equal(parseHubToOfficeMessage({ origin: ORIGIN, data }, ORIGIN), null);
  }
});

test("office→hub: parses well-formed navigation messages", () => {
  assert.deepEqual(
    parseOfficeToHubMessage(
      { origin: ORIGIN, data: { v: 1, type: "hub:open-task", taskId: "t-42" } },
      ORIGIN,
    ),
    { v: 1, type: "hub:open-task", taskId: "t-42" },
  );
  assert.deepEqual(
    parseOfficeToHubMessage(
      { origin: ORIGIN, data: { v: 1, type: "hub:open-conversation", conversationId: "c-7" } },
      ORIGIN,
    ),
    { v: 1, type: "hub:open-conversation", conversationId: "c-7" },
  );
  assert.deepEqual(
    parseOfficeToHubMessage(
      { origin: ORIGIN, data: { v: 1, type: "hub:open-agents" } },
      ORIGIN,
    ),
    { v: 1, type: "hub:open-agents" },
  );
  assert.deepEqual(
    parseOfficeToHubMessage(
      { origin: ORIGIN, data: { v: 1, type: "hub:open-agents", path: "/agents/new" } },
      ORIGIN,
    ),
    { v: 1, type: "hub:open-agents", path: "/agents/new" },
  );
});

test("office→hub: open-agents paths are pinned to the /agents routes", () => {
  const cases: unknown[] = [
    { v: 1, type: "hub:open-agents", path: "/tasks" },
    { v: 1, type: "hub:open-agents", path: "//evil.example.com/agents" },
    { v: 1, type: "hub:open-agents", path: "https://evil.example.com/agents" },
    { v: 1, type: "hub:open-agents", path: "/agents//new" },
    { v: 1, type: "hub:open-agents", path: "/agents/new extra" },
    { v: 1, type: "hub:open-agents", path: `/agents/${"x".repeat(300)}` },
    { v: 1, type: "hub:open-agents", path: 7 },
  ];
  for (const data of cases) {
    assert.equal(parseOfficeToHubMessage({ origin: ORIGIN, data }, ORIGIN), null);
  }
});

test("office→hub: drops messages from a foreign origin", () => {
  const data = { v: 1, type: "hub:open-task", taskId: "t-42" };
  assert.equal(parseOfficeToHubMessage({ origin: "https://evil.example.com", data }, ORIGIN), null);
  assert.equal(parseOfficeToHubMessage({ origin: "", data }, ORIGIN), null);
  // A missing expected origin fails closed rather than matching "".
  assert.equal(parseOfficeToHubMessage({ origin: "", data }, ""), null);
});

test("office→hub: drops malformed envelopes and ids", () => {
  const cases: unknown[] = [
    null,
    "hub:open-task",
    ["hub:open-task"],
    { type: "hub:open-task", taskId: "t-42" }, // no version
    { v: 2, type: "hub:open-task", taskId: "t-42" }, // wrong version
    { v: 1, type: "hub:open-task" }, // no id
    { v: 1, type: "hub:open-task", taskId: "" },
    { v: 1, type: "hub:open-task", taskId: 42 },
    { v: 1, type: "hub:open-task", taskId: "x".repeat(300) },
    { v: 1, type: "hub:open-conversation", conversationId: { id: "c-7" } },
    { v: 1, type: "hub:something-else", taskId: "t-42" }, // unknown type
    { v: 1, type: "office:focus-agent", agentId: "a-1" }, // wrong direction
  ];
  for (const data of cases) {
    assert.equal(parseOfficeToHubMessage({ origin: ORIGIN, data }, ORIGIN), null);
  }
});

test("hub→office: parses focus, board, and edit messages", () => {
  assert.deepEqual(
    parseHubToOfficeMessage(
      { origin: ORIGIN, data: { v: 1, type: "office:focus-agent", agentId: "saad" } },
      ORIGIN,
    ),
    { v: 1, type: "office:focus-agent", agentId: "saad" },
  );
  assert.deepEqual(
    parseHubToOfficeMessage({ origin: ORIGIN, data: { v: 1, type: "office:open-board" } }, ORIGIN),
    { v: 1, type: "office:open-board" },
  );
  assert.deepEqual(
    parseHubToOfficeMessage(
      { origin: ORIGIN, data: { v: 1, type: "office:open-board", taskId: "t-9" } },
      ORIGIN,
    ),
    { v: 1, type: "office:open-board", taskId: "t-9" },
  );
  assert.deepEqual(
    parseHubToOfficeMessage(
      { origin: ORIGIN, data: { v: 1, type: "office:edit-agent", agentId: "saad" } },
      ORIGIN,
    ),
    { v: 1, type: "office:edit-agent", agentId: "saad" },
  );
});

test("hub→office: drops foreign origins, unknown types, and bad ids", () => {
  assert.equal(
    parseHubToOfficeMessage(
      { origin: "https://evil.example.com", data: { v: 1, type: "office:focus-agent", agentId: "saad" } },
      ORIGIN,
    ),
    null,
  );
  const cases: unknown[] = [
    { v: 1, type: "office:focus-agent" },
    { v: 1, type: "office:focus-agent", agentId: "" },
    { v: 1, type: "office:open-board", taskId: 9 },
    { v: 1, type: "office:edit-agent" }, // no id
    { v: 1, type: "office:edit-agent", agentId: "" },
    { v: 1, type: "office:edit-agent", agentId: 7 },
    { v: 1, type: "office:edit-agent", agentId: "x".repeat(300) },
    { v: 1, type: "office:teleport", agentId: "saad" },
    { v: 1, type: "hub:open-task", taskId: "t-42" }, // wrong direction
  ];
  for (const data of cases) {
    assert.equal(parseHubToOfficeMessage({ origin: ORIGIN, data }, ORIGIN), null);
  }
});
