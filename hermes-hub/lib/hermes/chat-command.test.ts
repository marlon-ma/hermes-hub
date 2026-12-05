import assert from "node:assert/strict";
import test from "node:test";

test("outcome tracker recognizes cancellation at every CRLF split before EOF", () => {
  const bytes = new TextEncoder().encode('event: tool.started\r\ndata: {"tool_name":"browser_execute"}\r\n\r\nevent: run.cancelled\r\ndata: {}\r\n\r\n');
  for (let split = 0; split <= bytes.length; split++) {
    const tracker = new RuntimeStreamOutcomeTracker();
    tracker.push(bytes.slice(0, split));
    tracker.push(bytes.slice(split));
    assert.equal(tracker.metadata().runtimeCancellationEvent, true, `split ${split}`);
    assert.equal(tracker.metadata().runtimeToolActivity, true, `split ${split}`);
    assert.equal(tracker.finish(), "uncertain");
  }
});
import {
  acknowledgedCancellationHasNoObservedEffects,
  boundedGoalInstructions,
  chatCommandDigest,
  chatCommandRegistryKey,
  chatTargetScopeDigest,
  ChatCommandAbortRegistry,
  chatSessionDigest,
  goalTerminalStatus,
  isChatCommandId,
  parseChatCommandClaim,
  RuntimeStreamOutcomeTracker,
  runtimeStopAcknowledgment,
  stripGoalTerminalStatus,
  wrapTrackedRuntimeStream,
} from "./chat-command.ts";

test("executor Stop acknowledgement is independent of effects review and ledger persistence", () => {
  assert.deepEqual(runtimeStopAcknowledgment({ status: "cancelled" }), { executorStopped: true });
  assert.deepEqual(runtimeStopAcknowledgment(null, { outcome: "uncertain", persisted: false, executorStopped: true }), { executorStopped: true });
  for (const status of ["stopping", "completed", "failed", "running"] as const) {
    assert.deepEqual(runtimeStopAcknowledgment({ status }, { outcome: "cancelled", persisted: true }), {});
  }
  assert.deepEqual(runtimeStopAcknowledgment(null), {});
});

test("accepts canonical UUID command ids and rejects arbitrary text", () => {
  assert.equal(isChatCommandId("dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4"), true);
  assert.equal(isChatCommandId("retry-the-last-message"), false);
  assert.equal(isChatCommandId("dd2d76f0-2df6-4ee1-1dcb-0ddd21129fa4"), false);
});

test("claim parser rejects malformed database responses", () => {
  const runtimeId = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(parseChatCommandClaim({
    disposition: "started",
    runtime_id: runtimeId,
    runtime_profile: "default",
    state: "accepted",
    runtime_run_id: null,
  }), {
    assistantMessageId: null,
    blockingCommandId: null,
    disposition: "started",
    runtimeId,
    runtimeProfile: "default",
    runtimeRunId: null,
    state: "accepted",
  });
  assert.throws(() => parseChatCommandClaim({ disposition: "maybe", state: "accepted" }));
  assert.throws(() => parseChatCommandClaim({ disposition: "reused", state: "mystery" }));
  assert.deepEqual(parseChatCommandClaim({
    blocking_command_id: "dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4",
    disposition: "blocked",
    runtime_id: runtimeId,
    runtime_profile: null,
    state: "uncertain",
  }), {
    assistantMessageId: null,
    blockingCommandId: "dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4",
    disposition: "blocked",
    runtimeId,
    runtimeProfile: null,
    runtimeRunId: null,
    state: "uncertain",
  });
  assert.throws(() => parseChatCommandClaim({
    disposition: "started",
    runtime_id: "not-a-runtime",
    state: "accepted",
  }), /runtime snapshot/i);
  assert.throws(() => parseChatCommandClaim({
    disposition: "started",
    runtime_id: runtimeId,
    runtime_profile: "../wrong",
    state: "accepted",
  }), /profile snapshot/i);
});

test("command digest is deterministic and covers execution-affecting fields", () => {
  const base = {
    attachments: [{ dataUrl: "data:image/png;base64,abc", mimeType: "image/png", name: "a.png" }],
    message: "hello",
    model: "openai-codex/gpt-5.6-terra",
    provider: "",
    sessionId: "hub_personal_deadbeef_chat",
    targetScopeHash: chatTargetScopeDigest("workspace:personal:default"),
    title: "Greeting",
    goalMode: false,
  };
  assert.equal(chatCommandDigest(base), chatCommandDigest({ ...base }));
  assert.notEqual(chatCommandDigest(base), chatCommandDigest({ ...base, message: "hello!" }));
  assert.notEqual(
    chatCommandDigest(base),
    chatCommandDigest({ ...base, attachments: [{ ...base.attachments[0], dataUrl: "data:image/png;base64,xyz" }] }),
  );
  assert.notEqual(chatCommandDigest(base), chatCommandDigest({ ...base, goalMode: true }));
  assert.notEqual(chatCommandDigest(base), chatCommandDigest({ ...base, targetScopeHash: chatTargetScopeDigest("agent:abc") }));
  assert.notEqual(chatCommandDigest(base), chatCommandDigest({ ...base, title: "Different title" }));

  const beforeReprovision = { ...base, runtimeId: "11111111-1111-4111-8111-111111111111" };
  const afterReprovision = { ...base, runtimeId: "22222222-2222-4222-8222-222222222222" };
  assert.equal(chatCommandDigest(beforeReprovision), chatCommandDigest(afterReprovision));
});

test("goal mode uses ephemeral instructions instead of changing the persisted user message", () => {
  const instructions = boundedGoalInstructions();
  assert.match(instructions, /HERMES_GOAL_STATUS: complete/);
  assert.match(instructions, /HERMES_GOAL_STATUS: blocked/);
  assert.doesNotMatch(instructions, /ship the fix/);
});

test("session digest hides the raw runtime session identifier", () => {
  const sessionId = "hub_personal_deadbeef_private-conversation";
  const digest = chatSessionDigest(sessionId);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest.includes(sessionId), false);
});

test("target scope digest is opaque and separates workspace from agent profiles", () => {
  const workspace = chatTargetScopeDigest("workspace:personal:default");
  const agent = chatTargetScopeDigest("agent:abc:profile:support");
  assert.match(workspace, /^[0-9a-f]{64}$/);
  assert.notEqual(workspace, agent);
  assert.equal(agent.includes("support"), false);
});

test("live cancellation registry keys are isolated by user", () => {
  const commandId = "dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4";
  assert.notEqual(chatCommandRegistryKey("user-a", commandId), chatCommandRegistryKey("user-b", commandId));
});

test("stream outcome succeeds only after a terminal assistant completion", () => {
  const tracker = new RuntimeStreamOutcomeTracker();
  tracker.push(new TextEncoder().encode("event: assistant.delta\ndata: {\"delta\":\"hi\"}\n\n"));
  assert.equal(tracker.finish(), "uncertain");

  const completed = new RuntimeStreamOutcomeTracker();
  completed.push(new TextEncoder().encode("event: assistant.completed\ndata: {\"content\":\"hi\"}\n\n"));
  assert.equal(completed.finish(), "succeeded");
});

test("stream outcome captures the exact assistant message pointer", () => {
  const tracker = new RuntimeStreamOutcomeTracker();
  tracker.push(new TextEncoder().encode(
    "event: assistant.completed\ndata: {\"message_id\":\"msg_abc123\",\"persisted_message_id\":\"42\",\"run_id\":\"run_xyz789\",\"content\":\"hi\"}\n\n",
  ));
  assert.equal(tracker.finish(), "succeeded");
  assert.deepEqual(tracker.metadata(), {
    persistedAssistantMessageId: "42",
    runtimeCancellationEvent: false,
    runtimeRunId: "run_xyz789",
    runtimeToolActivity: false,
    streamMessageId: "msg_abc123",
  });
});

test("cancellation metadata preserves evidence that a tool may already have effects", () => {
  const tracker = new RuntimeStreamOutcomeTracker();
  tracker.push(new TextEncoder().encode(
    "event: tool.started\ndata: {\"tool_name\":\"gmail_send\"}\n\n"
      + "event: run.cancelled\ndata: {}\n\n",
  ));
  assert.equal(tracker.finish(), "uncertain");
  assert.equal(tracker.metadata().runtimeCancellationEvent, true);
  assert.equal(tracker.metadata().runtimeToolActivity, true);
});

test("runtime-side tool evidence keeps an acknowledged Stop behind the review barrier", () => {
  assert.equal(acknowledgedCancellationHasNoObservedEffects({
    runtimeCancellationProven: true,
    runtimeToolActivity: false,
    streamToolActivity: false,
  }), true);
  assert.equal(acknowledgedCancellationHasNoObservedEffects({
    runtimeCancellationProven: true,
    runtimeToolActivity: true,
    streamToolActivity: false,
  }), false);
  assert.equal(acknowledgedCancellationHasNoObservedEffects({
    runtimeCancellationProven: true,
    runtimeToolActivity: false,
    streamToolActivity: true,
  }), false);
  assert.equal(acknowledgedCancellationHasNoObservedEffects({
    runtimeCancellationProven: false,
    runtimeToolActivity: false,
    streamToolActivity: false,
  }), false);
});

test("the ephemeral stream id is never promoted to a persisted message pointer", () => {
  const tracker = new RuntimeStreamOutcomeTracker();
  tracker.push(new TextEncoder().encode(
    "event: assistant.completed\ndata: {\"message_id\":\"msg_ephemeral\",\"content\":\"hi\"}\n\n",
  ));
  tracker.finish();
  assert.equal(tracker.metadata().streamMessageId, "msg_ephemeral");
  assert.equal(tracker.metadata().persistedAssistantMessageId, null);
});

test("stream outcome recognizes split frames and explicit runtime errors", () => {
  const completed = new RuntimeStreamOutcomeTracker();
  completed.push(new TextEncoder().encode("event: assistant.compl"));
  completed.push(new TextEncoder().encode("eted\ndata: {\"content\":\"done\"}\n\n"));
  assert.equal(completed.finish(), "succeeded");

  const failed = new RuntimeStreamOutcomeTracker();
  failed.push(new TextEncoder().encode("event: error\ndata: {\"message\":\"provider failed\"}\n\n"));
  assert.equal(failed.finish(), "uncertain");
});

test("runtime failure and cancellation stay uncertain despite late completion frames", () => {
  const tracker = new RuntimeStreamOutcomeTracker();
  tracker.push(new TextEncoder().encode("event: run.failed\ndata: {\"message\":\"failed\"}\n\n"));
  tracker.push(new TextEncoder().encode("event: assistant.completed\ndata: {\"content\":\"partial\"}\n\n"));
  assert.equal(tracker.finish(), "uncertain");

  const cancelled = new RuntimeStreamOutcomeTracker();
  cancelled.push(new TextEncoder().encode("event: run.cancelled\ndata: {}\n\n"));
  cancelled.push(new TextEncoder().encode("event: assistant.completed\ndata: {\"content\":\"late\"}\n\n"));
  assert.equal(cancelled.finish(), "uncertain");
  assert.equal(cancelled.metadata().runtimeCancellationEvent, true);
});

test("goal quality gate never reports success without an explicit completion marker", () => {
  const incomplete = new RuntimeStreamOutcomeTracker({ goalMode: true });
  incomplete.push(new TextEncoder().encode(
    "event: assistant.completed\ndata: {\"content\":\"I think this is done\"}\n\n",
  ));
  assert.equal(incomplete.finish(), "uncertain");

  incomplete.push(new TextEncoder().encode(
    "event: assistant.completed\ndata: {\"content\":\"Late claim.\\nHERMES_GOAL_STATUS: complete\"}\n\n",
  ));
  assert.equal(incomplete.finish(), "uncertain");

  const complete = new RuntimeStreamOutcomeTracker({ goalMode: true });
  complete.push(new TextEncoder().encode(
    "event: assistant.completed\ndata: {\"content\":\"Verified.\\nHERMES_GOAL_STATUS: complete\"}\n\n",
  ));
  assert.equal(complete.finish(), "succeeded");

  const blocked = new RuntimeStreamOutcomeTracker({ goalMode: true });
  blocked.push(new TextEncoder().encode(
    "event: assistant.completed\ndata: {\"content\":\"Need approval.\\nHERMES_GOAL_STATUS: blocked\"}\n\n",
  ));
  assert.equal(blocked.finish(), "blocked");
});

test("goal status must be the final exact line and can be hidden from the transcript", () => {
  assert.equal(goalTerminalStatus("done\nHERMES_GOAL_STATUS: complete"), "complete");
  assert.equal(goalTerminalStatus("blocked\nHERMES_GOAL_STATUS: blocked\nmore text"), null);
  assert.equal(goalTerminalStatus("HERMES_GOAL_STATUS: complete-ish"), null);
  assert.equal(stripGoalTerminalStatus("done\nHERMES_GOAL_STATUS: complete"), "done");
});

test("tracked stream preserves bytes and reports its terminal outcome once", async () => {
  const bytes = new TextEncoder().encode(
    "event: assistant.completed\ndata: {\"content\":\"done\"}\n\n",
  );
  const outcomes: string[] = [];
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 17));
      controller.enqueue(bytes.slice(17));
      controller.close();
    },
  });
  const response = new Response(wrapTrackedRuntimeStream(source, async (outcome) => {
    outcomes.push(outcome);
  }));
  assert.equal(await response.text(), new TextDecoder().decode(bytes));
  assert.deepEqual(outcomes, ["succeeded"]);
});

test("downstream disconnect detaches without cancelling runtime work", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let sourceCancelled = false;
  let resolveOutcome!: (value: string) => void;
  const outcome = new Promise<string>((resolve) => { resolveOutcome = resolve; });
  const source = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("event: assistant.delta\ndata: {\"delta\":\"hi\"}\n\n"));
      await gate;
      controller.enqueue(new TextEncoder().encode("event: assistant.completed\ndata: {\"content\":\"done\"}\n\n"));
      controller.close();
    },
    cancel() { sourceCancelled = true; },
  });
  const reader = wrapTrackedRuntimeStream(source, (value) => resolveOutcome(value)).getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel("page navigation");
  release();
  assert.equal(await outcome, "succeeded");
  assert.equal(sourceCancelled, false);
});

test("abort registry supports explicit stop without stale unregister races", () => {
  const registry = new ChatCommandAbortRegistry();
  const first = new AbortController();
  const second = new AbortController();
  const unregisterFirst = registry.register("dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4", first);
  registry.register("dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4", second);
  unregisterFirst();
  assert.equal(registry.abort("dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4"), true);
  assert.equal(first.signal.aborted, false);
  assert.equal(second.signal.aborted, true);
  assert.equal(registry.abort("dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4"), false);
});

test("abort registry can reserve a controller before committing cancellation", () => {
  const registry = new ChatCommandAbortRegistry();
  const controller = new AbortController();
  registry.register("command", controller);
  assert.equal(registry.take("command"), controller);
  assert.equal(controller.signal.aborted, false);
  assert.equal(registry.take("command"), null);
});
