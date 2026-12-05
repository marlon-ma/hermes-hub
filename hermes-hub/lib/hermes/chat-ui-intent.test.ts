import assert from "node:assert/strict";
import test from "node:test";

import {
  buildChatUiIntentPrompt,
  parseChatUiIntent,
} from "./chat-ui-intent.ts";

const valid = {
  action: "approve_invoice",
  label: "Approve invoice",
  payload: { amount: 42, invoice: "INV-4" },
  source: "mcp-app",
  surfaceId: "assistant-1:invoice",
};

test("validates and normalizes native, A2UI, and MCP App intents", () => {
  assert.deepEqual(parseChatUiIntent(valid), valid);
  assert.equal(parseChatUiIntent({ ...valid, source: "a2ui" })?.source, "a2ui");
  assert.equal(parseChatUiIntent({ ...valid, source: "native" })?.source, "native");
});

test("rejects invalid action names, labels, sources, ids, payload depth, and byte size", () => {
  const variants: unknown[] = [
    { ...valid, action: "delete everything!" },
    { ...valid, label: "" },
    { ...valid, label: "x".repeat(90) },
    { ...valid, source: "iframe" },
    { ...valid, surfaceId: "bad id" },
    { ...valid, payload: "x".repeat(13_000) },
  ];
  let deep: unknown = "leaf";
  for (let index = 0; index < 10; index += 1) deep = { child: deep };
  variants.push({ ...valid, payload: deep });
  for (const value of variants) assert.equal(parseChatUiIntent(value), null);
});

test("rejects unsafe URL values nested in an otherwise valid payload", () => {
  assert.equal(parseChatUiIntent({ ...valid, payload: { url: "javascript:alert(1)" } }), null);
  assert.equal(parseChatUiIntent({ ...valid, payload: { href: "data:text/html,bad" } }), null);
  assert.notEqual(parseChatUiIntent({ ...valid, payload: { url: "https://example.com/invoice" } }), null);
  assert.notEqual(parseChatUiIntent({ ...valid, payload: { href: "/knowledge/invoice" } }), null);
});

test("builds a stable visible follow-up prompt with sorted JSON", () => {
  const prompt = buildChatUiIntentPrompt({
    ...valid,
    payload: { z: 1, a: { y: 2, b: 3 } },
  });
  assert.equal(prompt, [
    "[Interactive action: Approve invoice]",
    "Source: mcp-app",
    "Surface: assistant-1:invoice",
    "Action: approve_invoice",
    "Payload:",
    '{"a":{"b":3,"y":2},"z":1}',
  ].join("\n"));
  assert.equal(buildChatUiIntentPrompt({ ...valid, action: "bad action" }), null);
});
