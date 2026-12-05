import assert from "node:assert/strict";
import test from "node:test";
import { consumeSupportAnalysis, generateSupportDraft, type SupportDraftState } from "./support-draft-client.ts";

function stream(events: Array<[string, Record<string, unknown>]>) {
  return new Response(events.map(([name, data]) => `event: ${name}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("analysis surfaces runtime failures even after partial content", async () => {
  const updates: string[] = [];
  await assert.rejects(consumeSupportAnalysis(stream([
    ["assistant.delta", { delta: "Partial diagnosis" }],
    ["run.failed", { message: "Intercom unavailable" }],
  ]), (text) => updates.push(text)), /Intercom unavailable/);
  assert.deepEqual(updates, ["Partial diagnosis"]);
});

test("analysis rejects a stream that closes before its final reply", async () => {
  await assert.rejects(consumeSupportAnalysis(stream([
    ["assistant.delta", { delta: "Partial diagnosis" }],
  ]), () => {}), /before.*complet/i);
});

test("analysis accepts a complete reply and ignores tool chatter", async () => {
  const updates: string[] = [];
  const result = await consumeSupportAnalysis(stream([
    ["tool.progress", { delta: "Internal tool output" }],
    ["assistant.delta", { delta: "Checking" }],
    ["assistant.completed", { content: "Verified diagnosis" }],
  ]), (text) => updates.push(text));
  assert.equal(result, "Verified diagnosis");
  assert.deepEqual(updates, ["Checking", "Verified diagnosis"]);
});

const supportCase = { id: "123", subject: "Card declined", customer: "Customer", preview: "Please check." };

test("draft generation binds evidence to the selected case before publishing a ready state", async (t) => {
  let requestBody: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requestBody = JSON.parse(String(init.body));
    return stream([
      ["tool.completed", { tool_name: "intercom_get_conversation", args: { conversation_id: "123" } }],
      ["assistant.completed", { content: "Please try the steps below." }],
    ]);
  });
  const states: SupportDraftState[] = [];
  await generateSupportDraft(supportCase, (state) => states.push(state), "test-principal");
  assert.equal(requestBody.workspaceMode, "company");
  assert.equal(requestBody.recoveryPrincipal, "test-principal");
  assert.match(String(requestBody.message), /conversation_id 123/);
  assert.match(String(requestBody.message), /Never call a write/);
  assert.equal(states.at(-1)?.running, false);
  assert.equal(states.at(-1)?.verified, true);
  assert.equal(states.at(-1)?.content, "Please try the steps below.");
});

test("draft generation never publishes a ready state for another case's evidence", async (t) => {
  t.mock.method(globalThis, "fetch", async () => stream([
    ["tool.completed", { tool_name: "intercom_get_conversation", args: { conversation_id: "456" } }],
    ["assistant.completed", { content: "Reply for another customer" }],
  ]));
  const states: SupportDraftState[] = [];
  await assert.rejects(generateSupportDraft(supportCase, (state) => states.push(state), "test-principal"), /did not verify/i);
  assert.equal(states.some((state) => !state.running), false);
});

test("a failed run cannot publish a ready draft even after assistant.completed", async (t) => {
  t.mock.method(globalThis, "fetch", async () => stream([
    ["tool.completed", { tool_name: "intercom_get_conversation", args: { conversation_id: "123" } }],
    ["assistant.completed", { content: "Candidate reply" }],
    ["run.failed", { message: "Final verification failed" }],
  ]));
  const states: SupportDraftState[] = [];
  await assert.rejects(generateSupportDraft(supportCase, (state) => states.push(state), "test-principal"), /Final verification failed/);
  assert.equal(states.some((state) => !state.running), false);
});
