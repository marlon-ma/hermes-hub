import assert from "node:assert/strict";
import test from "node:test";
import { approvalStatus, resolveActionApproval, partitionConversationApprovals, type ActionApproval } from "./approvals.ts";

const approval: ActionApproval = {
  id: "c333386d-60e4-43c5-8a6a-ae484f8d0824", proposal_ref: "f351e782-7db8-431a-8b90-e62a164b1949",
  action: "gmail.send", payload_summary: { subject: "Hello" }, status: "pending",
  created_at: "2026-09-07T00:00:00Z", expires_at: "2026-09-07T01:00:00Z",
};

test("pending decisions expire, malformed expiry fails closed, resolved states stay resolved", () => {
  assert.equal(approvalStatus(approval, Date.parse("2026-09-07T01:00:00Z")), "expired");
  assert.equal(approvalStatus({ ...approval, expires_at: "bad" }, 0), "expired");
  assert.equal(approvalStatus({ ...approval, status: "approved" }, Date.now()), "approved");
});

test("only exact references associate approvals with a conversation; native cards are not duplicated", () => {
  assert.deepEqual(partitionConversationApprovals([approval], [{ content: `Review ${approval.proposal_ref}` }]), { contextual: [approval], other: [] });
  assert.deepEqual(partitionConversationApprovals([approval], [{ content: "Review this email" }]), { contextual: [], other: [approval] });
  assert.deepEqual(partitionConversationApprovals([approval], [{ content: "", uiParts: [{ kind: "approval", reference: approval.proposal_ref! }] }]), { contextual: [], other: [] });
  assert.deepEqual(partitionConversationApprovals([approval], [{ content: `x${approval.proposal_ref}y` }]), { contextual: [], other: [approval] });
});

test("decision request sends only the decision and returns confirmed server status", async (t) => {
  let sent: unknown;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, `/api/approvals/${approval.id}`);
    sent = JSON.parse(String(init.body));
    return Response.json({ ok: true, status: "approved" });
  });
  assert.equal(await resolveActionApproval(approval.id, "approved"), "approved");
  assert.deepEqual(sent, { decision: "approved" });
});

test("network errors and stale conflicts never resolve a card optimistically", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "This approval is no longer actionable." }, { status: 409 }));
  await assert.rejects(resolveActionApproval(approval.id, "approved"), /no longer actionable/);
  t.mock.method(globalThis, "fetch", async () => new Response("Bad gateway", { status: 502 }));
  await assert.rejects(resolveActionApproval(approval.id, "approved"), /could not be saved/);
});
