import assert from "node:assert/strict";
import test from "node:test";
import { emailApprovalPreview } from "./approval-presentation.ts";
import type { ActionApproval } from "./approvals.ts";
const base: ActionApproval = { id: "a", action: "gmail.thread.reply", status: "pending", created_at: "", expires_at: "", payload_summary: { toolkit: "gmail", tool: "GMAIL_REPLY_TO_THREAD", connected_account_id: "ca_private", arguments: { recipient_email: "debbie@example.test", message_body: "Hello Debbie\nPlease confirm.", cc: '["other@example.test"]', thread_id: "private-id" } } };
test("Gmail replies show a human action, recipient and message instead of provider identifiers", () => {
  const view = emailApprovalPreview(base)!;
  assert.equal(view.title, "Reply to debbie@example.test");
  assert.equal(view.confirmLabel, "Send reply");
  assert.equal(view.body, "Hello Debbie\nPlease confirm.");
  assert.deepEqual(view.cc, ["other@example.test"]);
  assert.doesNotMatch(JSON.stringify(view), /ca_private|private-id|GMAIL_REPLY/);
});
test("redacted or shortened bodies are never represented as a complete draft", () => {
  const redacted = emailApprovalPreview({ ...base, payload_summary: { ...base.payload_summary, arguments: { message_body: "[redacted]" } } })!;
  assert.equal(redacted.body, null);
  assert.equal(redacted.incomplete, true);
  assert.equal(redacted.title, "Reply to an email thread");
  const short = emailApprovalPreview({ ...base, payload_summary: { ...base.payload_summary, preview_truncated: true } })!;
  assert.equal(short.incomplete, true);
});
test("legacy sends and non-email actions stay distinct", () => {
  assert.equal(emailApprovalPreview({ ...base, action: "gmail.send", payload_summary: { to: ["recipient@example.test"], subject: "Hello", body_preview: "Preview" } })?.confirmLabel, "Send email");
  assert.equal(emailApprovalPreview({ ...base, action: "calendar.create", payload_summary: {} }), null);
});
