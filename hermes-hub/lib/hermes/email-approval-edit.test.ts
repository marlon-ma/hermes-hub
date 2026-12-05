import assert from "node:assert/strict";
import test from "node:test";
import { parseEmailApprovalEdit, editableEmailApproval } from "./email-approval-edit.ts";
const edit = { to: ["debbie@example.test"], cc: [], bcc: [], subject: "Updated", body: "My exact reply\n谢谢" };
test("email edits preserve exact text and validate destinations and bounds", () => {
  assert.deepEqual(parseEmailApprovalEdit(edit), edit);
  for (const change of [{ to: [] }, { to: ["a@example.test\nBcc: evil@example.test"] }, { body: "" }, { body: "a".repeat(16001) }, { thread_id: "other" }]) {
    assert.equal(parseEmailApprovalEdit({ ...edit, ...change }), null);
  }
});
test("only Gmail send/reply proposals offer editing", () => {
  const summary = { toolkit: "gmail", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@example.test", body: "hello" } };
  assert.equal(editableEmailApproval(summary), true);
  for (const change of [{ tool: "GMAIL_DELETE_MESSAGE" }, { toolkit: "github" }]) assert.equal(editableEmailApproval({ ...summary, ...change }), false);
});
