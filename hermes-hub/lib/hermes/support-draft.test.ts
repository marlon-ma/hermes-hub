import assert from "node:assert/strict";
import test from "node:test";

import {
  completeSupportDraft,
  initialSupportDraftStreamState,
  reduceSupportDraftStream,
  selectVisibleSupportCase,
} from "./support-draft.ts";

test("selected support case always comes from the visible result set", () => {
  const open = { id: "open" };
  const resolved = { id: "resolved" };

  assert.equal(selectVisibleSupportCase([resolved], "open"), resolved);
  assert.equal(selectVisibleSupportCase([open, resolved], "resolved"), resolved);
  assert.equal(selectVisibleSupportCase([], "open"), undefined);
});

test("support draft is not verified by content or unrelated tool activity", () => {
  let state = initialSupportDraftStreamState();
  state = reduceSupportDraftStream(state, "tool.completed", {
    tool_name: "search_company_brain",
  });
  state = reduceSupportDraftStream(state, "assistant.completed", {
    content: "A plausible but unverified reply",
  });

  assert.equal(state.intercomConversationVerified, false);
  assert.throws(
    () => completeSupportDraft(state),
    /did not verify the complete Intercom conversation/i,
  );
});

test("support draft becomes usable only after intercom_get_conversation completes", () => {
  let state = initialSupportDraftStreamState();
  state = reduceSupportDraftStream(state, "assistant.delta", { delta: "Thanks" });
  state = reduceSupportDraftStream(state, "tool.started", {
    tool_name: "intercom_get_conversation",
  });
  assert.equal(state.intercomConversationVerified, false);

  state = reduceSupportDraftStream(state, "tool.completed", {
    tool_name: "mcp__intercom__intercom_get_conversation",
  });
  state = reduceSupportDraftStream(state, "assistant.completed", {
    content: "Thanks for reaching out. Here is the verified answer.",
  });

  assert.equal(state.intercomConversationVerified, true);
  assert.equal(completeSupportDraft(state), "Thanks for reaching out. Here is the verified answer.");
});

test("lookalike tool names cannot satisfy the Intercom evidence gate", () => {
  const state = reduceSupportDraftStream(initialSupportDraftStreamState(), "tool.completed", {
    tool_name: "fake_intercom_get_conversation",
  });
  assert.equal(state.intercomConversationVerified, false);
});

test("irrelevant SSE frames preserve accumulator identity", () => {
  const state = initialSupportDraftStreamState();
  assert.equal(reduceSupportDraftStream(state, "run.started", {}), state);
});

test("a disconnected draft stream cannot turn partial text into a ready reply", () => {
  let state = initialSupportDraftStreamState();
  state = reduceSupportDraftStream(state, "tool.completed", { tool_name: "intercom_get_conversation" });
  state = reduceSupportDraftStream(state, "assistant.delta", { delta: "We have checked your" });

  assert.throws(() => completeSupportDraft(state), /before.*complet|incomplete/i);
});

test("a case-specific draft requires evidence for the selected conversation", () => {
  let state = initialSupportDraftStreamState("case-123");
  state = reduceSupportDraftStream(state, "tool.completed", {
    tool_name: "intercom_get_conversation",
    args: { conversation_id: "case-456" },
  });
  state = reduceSupportDraftStream(state, "assistant.completed", { content: "Reply for the wrong case." });
  assert.throws(() => completeSupportDraft(state), /did not verify/i);

  state = reduceSupportDraftStream(state, "tool.completed", {
    tool_name: "intercom_get_conversation",
    args: { conversation_id: "case-123" },
  });
  state = reduceSupportDraftStream(state, "assistant.completed", { content: "Reply using the selected case." });
  assert.equal(completeSupportDraft(state), "Reply using the selected case.");
});
