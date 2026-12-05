import assert from "node:assert/strict";
import test from "node:test";
import { approvalContinuation, isApprovalContinuationMessage } from "./approval-continuation.ts";
const id = "c333386d-60e4-43c5-8a6a-ae484f8d0824";
const reference = "f351e782-7db8-431a-8b90-e62a164b1949";
const intent = { action: "approval.continue", source: "native", payload: { id, reference, decision: "approved" } };
test("confirmed decision reuses an idempotency key and requires a reference in this conversation", () => {
  const messages = [{ content: "review", uiParts: [{ kind: "approval", reference }] }];
  const next = approvalContinuation(intent, messages)!;
  assert.equal(next.commandId, id);
  assert.match(next.message, /identical arguments/);
  assert.match(next.message, /actual execution result/);
  assert.equal(approvalContinuation(intent, []), null);
  assert.equal(approvalContinuation({ ...intent, source: "a2ui" }, messages), null);
  assert.equal(approvalContinuation({ ...intent, payload: { ...intent.payload, decision: "pending" } }, messages), null);
  assert.deepEqual(approvalContinuation(intent, messages), next);
  assert.equal(isApprovalContinuationMessage(next.message), true);
  assert.equal(isApprovalContinuationMessage(`Continue the action for approval ${reference}. My own message.`), false);
});
