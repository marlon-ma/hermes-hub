import assert from "node:assert/strict";
import test from "node:test";
import {
  acknowledgementSucceeded,
  classifyChatCommandStatus,
  classifyStopResponse,
  isAuthoritativeTerminalResolution,
  isClientChatCommandId,
  parseChatCommandStatus,
  retainsCommandIdentity,
} from "./chat-command-status.ts";

const commandId = "dd2d76f0-2df6-4ee1-9dcb-0ddd21129fa4";

test("status parser rejects malformed or unknown ledger responses", () => {
  assert.throws(() => parseChatCommandStatus(null));
  assert.throws(() => parseChatCommandStatus({ commandId, state: "mystery" }));
  assert.throws(() => parseChatCommandStatus({ commandId, state: "succeeded", answer: 42 }));
  assert.throws(() => parseChatCommandStatus({ commandId, state: "succeeded", reviewed: "yes" }));
  assert.deepEqual(parseChatCommandStatus({ commandId, state: "running" }), { commandId, state: "running" });
  assert.deepEqual(parseChatCommandStatus({ commandId, state: "stopping" }), { commandId, state: "stopping" });
  assert.deepEqual(
    parseChatCommandStatus({ assistantMessageId: "42", commandId, state: "succeeded", answer: "done" }),
    { assistantMessageId: "42", commandId, state: "succeeded", answer: "done" },
  );
  assert.throws(() => parseChatCommandStatus({ assistantMessageId: "bad id", commandId, state: "succeeded" }));
});

test("stored command ids fail closed before they reach a status route", () => {
  assert.equal(isClientChatCommandId(commandId), true);
  assert.equal(isClientChatCommandId("not-a-command"), false);
  assert.throws(() => parseChatCommandStatus({ commandId: "not-a-command", state: "running" }));
});

test("only an exact succeeded answer is classified as replayable success", () => {
  assert.deepEqual(
    classifyChatCommandStatus({ answer: "done", commandId, state: "succeeded" }),
    { answer: "done", kind: "succeeded" },
  );
  assert.deepEqual(
    classifyChatCommandStatus({ assistantMessageId: "42", answer: "done", commandId, state: "succeeded" }),
    { assistantMessageId: "42", answer: "done", kind: "succeeded" },
  );
  assert.deepEqual(
    classifyChatCommandStatus({ commandId, state: "succeeded" }),
    { kind: "result_unavailable" },
  );
  assert.deepEqual(
    classifyChatCommandStatus({ commandId, reviewed: true, state: "succeeded" }),
    { kind: "resolved" },
  );
  assert.deepEqual(
    classifyChatCommandStatus({ commandId, state: "blocked" }),
    { kind: "result_unavailable" },
  );
});

test("uncertain outcomes preserve identity and never become automatic retries", () => {
  const uncertain = classifyChatCommandStatus({ commandId, state: "uncertain" });
  assert.deepEqual(uncertain, { kind: "uncertain" });
  assert.equal(retainsCommandIdentity(uncertain), true);
  assert.equal(retainsCommandIdentity({ kind: "failed" }), false);
  assert.equal(retainsCommandIdentity({ kind: "cancelled" }), false);
});

test("admission uncertainty retains identity but is not an authoritative terminal", () => {
  const admissionUnknown = { kind: "admission_unknown" } as const;
  assert.equal(retainsCommandIdentity(admissionUnknown), true);
  assert.equal(isAuthoritativeTerminalResolution(admissionUnknown), false);
  assert.equal(isAuthoritativeTerminalResolution({ kind: "pending" }), false);
  assert.equal(isAuthoritativeTerminalResolution({ kind: "uncertain" }), true);
  assert.equal(isAuthoritativeTerminalResolution({ kind: "result_unavailable" }), true);
  assert.equal(
    isAuthoritativeTerminalResolution({ answer: "durable reply", kind: "succeeded" }),
    true,
  );
});

test("active and every terminal state have an explicit classification", () => {
  assert.deepEqual(classifyChatCommandStatus({ commandId, state: "accepted" }), { kind: "pending" });
  assert.deepEqual(classifyChatCommandStatus({ commandId, state: "running" }), { kind: "pending" });
  assert.deepEqual(classifyChatCommandStatus({ commandId, state: "stopping" }), { kind: "pending" });
  assert.deepEqual(classifyChatCommandStatus({ commandId, state: "blocked" }), { kind: "result_unavailable" });
  assert.deepEqual(
    classifyChatCommandStatus({ answer: "Need approval", commandId, state: "blocked" }),
    { answer: "Need approval", kind: "blocked" },
  );
  assert.deepEqual(classifyChatCommandStatus({ commandId, state: "failed" }), { kind: "failed" });
  assert.deepEqual(classifyChatCommandStatus({ commandId, state: "cancelled" }), { kind: "cancelled" });
  assert.deepEqual(classifyChatCommandStatus({ commandId, state: "resolved" }), { kind: "resolved" });
});

test("Stop is shown as confirmed only after the server commits cancellation", () => {
  assert.equal(classifyStopResponse({ ok: true, state: "cancelled", status: 200 }), "confirmed");
  assert.equal(classifyStopResponse({ ok: false, state: "uncertain", status: 409 }), "uncertain");
  assert.equal(classifyStopResponse({ ok: false, state: "succeeded", status: 409 }), "reconcile");
  assert.equal(classifyStopResponse({ ok: true, state: "stopping", status: 202 }), "unconfirmed");
  assert.equal(classifyStopResponse({ ok: false, status: 502 }), "unconfirmed");
  assert.equal(classifyStopResponse({ ok: false, status: 0 }), "unconfirmed");
});

test("uncertain acknowledgement is idempotent after a lost response", () => {
  assert.equal(acknowledgementSucceeded({ ok: true, state: "resolved", status: 200 }), true);
  assert.equal(acknowledgementSucceeded({ ok: false, state: "resolved", status: 409 }), true);
  assert.equal(acknowledgementSucceeded({ ok: false, state: "uncertain", status: 503 }), false);
});
