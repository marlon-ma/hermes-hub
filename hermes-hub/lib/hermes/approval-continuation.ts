import { APPROVAL_REFERENCE, type ApprovalMessage } from "./approvals.ts";

function continuationMessage(reference: string) {
  return `Continue the action for approval ${reference}. Check its saved decision, then use the identical arguments and this proposal reference. If the decision is still syncing, wait for it; do not create another proposal. If it was already consumed, do not repeat the write. Report the actual execution result, not just the approval status.`;
}

/** Collapse only our exact generated command; never reinterpret ordinary prose. */
export function isApprovalContinuationMessage(message: string): boolean {
  const reference = message.match(/^Continue the action for approval ([0-9a-f-]{36})\./)?.[1];
  return Boolean(reference && APPROVAL_REFERENCE.test(reference) && message === continuationMessage(reference));
}

/** Native confirmation UI can request continuation; the gateway still checks
 * the actual saved decision and consumes the unchanged action exactly once. */
export function approvalContinuation(value: unknown, messages: ApprovalMessage[]): { commandId: string; message: string } | null {
  if (!value || typeof value !== "object") return null;
  const intent = value as Record<string, unknown>;
  if (intent.source !== "native" || intent.action !== "approval.continue" || !intent.payload || typeof intent.payload !== "object") return null;
  const { id, reference, decision } = intent.payload as Record<string, unknown>;
  if (typeof id !== "string" || !APPROVAL_REFERENCE.test(id) || typeof reference !== "string" || !APPROVAL_REFERENCE.test(reference) || decision !== "approved") return null;
  const linked = messages.some((message) => (message.uiParts ?? []).some((part) => part.kind === "approval" && (part.reference === reference || part.reference === id)) || (message.content.match(/\b[0-9a-f-]{36}\b/gi) ?? []).some((ref) => ref === id || ref === reference));
  if (!linked) return null;
  return {
    commandId: id,
    message: continuationMessage(reference),
  };
}
