import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_CHAT_UI_PARTS,
  isCompanyBrainSearchTool,
  parseChatUiPart,
  upsertChatUiPart,
  type ChatUiPart,
} from "./chat-ui-parts.ts";

const companyBrainPart: ChatUiPart = {
  id: "assistant-1:call-1",
  kind: "company-brain-search",
  phase: "streaming",
  presentation: "inline",
  query: "refund policy",
  toolCallId: "call-1",
  version: 1,
};

test("recognizes Company Brain search tool names without matching unrelated tools", () => {
  assert.equal(isCompanyBrainSearchTool("brain-search"), true);
  assert.equal(isCompanyBrainSearchTool("hawala/company_brain_search"), true);
  assert.equal(isCompanyBrainSearchTool("BRAIN-SEARCH query"), true);
  assert.equal(isCompanyBrainSearchTool("web_search"), false);
});

test("accepts each supported versioned surface and preserves bounded structured content", () => {
  assert.deepEqual(parseChatUiPart(companyBrainPart), companyBrainPart);

  const a2ui = {
    id: "assistant-1:weather",
    kind: "a2ui",
    messages: [{ beginRendering: { root: "root", surfaceId: "weather" } }],
    phase: "ready",
    presentation: "carousel",
    surfaceId: "weather",
    version: 1,
  };
  assert.deepEqual(parseChatUiPart(a2ui), a2ui);

  const mcp = {
    html: "<!doctype html><button>Approve</button>",
    id: "assistant-1:payment",
    kind: "mcp-app",
    phase: "ready",
    presentation: "fullscreen",
    resourceUri: "ui://payments/approval",
    toolInput: { invoice: "INV-4" },
    version: 1,
  };
  assert.deepEqual(parseChatUiPart(mcp), mcp);
});

test("fails closed for unknown versions, kinds, phases, presentations, and malformed identifiers", () => {
  for (const patch of [
    { version: 2 },
    { kind: "script" },
    { phase: "done" },
    { presentation: "background" },
    { id: "contains a space" },
  ]) {
    assert.equal(parseChatUiPart({ ...companyBrainPart, ...patch }), null);
  }
});

test("rejects oversized, too-deep, and excessive declarative payloads", () => {
  assert.equal(parseChatUiPart({ ...companyBrainPart, structuredContent: "x".repeat(140_000) }), null);
  let deep: unknown = "leaf";
  for (let index = 0; index < 15; index += 1) deep = { child: deep };
  assert.equal(parseChatUiPart({ ...companyBrainPart, structuredContent: deep }), null);

  assert.equal(parseChatUiPart({
    id: "assistant-1:a2ui",
    kind: "a2ui",
    messages: Array.from({ length: 65 }, () => ({})),
    phase: "ready",
    presentation: "inline",
    surfaceId: "surface",
    version: 1,
  }), null);
});

test("upsert is immutable, replaces matching parts, and enforces the per-message count", () => {
  const original = [companyBrainPart];
  const replacement = { ...companyBrainPart, phase: "ready" as const };
  const replaced = upsertChatUiPart(original, replacement);
  assert.notStrictEqual(replaced, original);
  assert.deepEqual(replaced, [replacement]);

  const full = Array.from({ length: MAX_CHAT_UI_PARTS }, (_, index) => ({
    ...companyBrainPart,
    id: `assistant-1:call-${index}`,
    toolCallId: `call-${index}`,
  }));
  assert.strictEqual(upsertChatUiPart(full, { ...companyBrainPart, id: "assistant-1:overflow" }), full);
});

test("accepts bounded AG-UI activity metadata and fragmented argument state", () => {
  assert.deepEqual(parseChatUiPart({
    ...companyBrainPart,
    activityMessageId: "activity-1",
    activityType: "HERMES_UI",
    argumentsBuffer: "{\"query\":\"refund",
  }), {
    ...companyBrainPart,
    activityMessageId: "activity-1",
    activityType: "HERMES_UI",
    argumentsBuffer: "{\"query\":\"refund",
  });
  assert.equal(parseChatUiPart({ ...companyBrainPart, activityMessageId: "bad id" }), null);
  assert.equal(parseChatUiPart({ ...companyBrainPart, argumentsBuffer: "x".repeat(4_001) }), null);
});

test("approval surfaces accept only a server lookup reference, never model supplied action details", () => {
  const part = { id: "approval:one", kind: "approval", reference: "f351e782-7db8-431a-8b90-e62a164b1949", phase: "ready", presentation: "inline", version: 1 };
  assert.deepEqual(parseChatUiPart(part), part);
  assert.equal(parseChatUiPart({ ...part, reference: "../../other-user" }), null);
  assert.equal(parseChatUiPart({ ...part, action: "gmail.send", payload_summary: { to: "forged@example.com" } }), null);
  assert.equal(parseChatUiPart({ ...part, status: "approved" }), null);
});
