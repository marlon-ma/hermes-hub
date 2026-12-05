import { approvalReferenceFromResult } from "./approvals.ts";
import type { ApprovalPart } from "./chat-ui-parts.ts";

/** Recover exact tool references from the authorized runtime session. No
 * account-wide or text-similarity matching; unrelated conversations stay out. */
export function approvalPartsByMessage(messages: { role?: unknown; content?: unknown }[]): Map<number, ApprovalPart[]> {
  const result = new Map<number, ApprovalPart[]>();
  const seen = new Set<string>();
  let pending: ApprovalPart[] = [];
  let assistant = -1;
  function flush(index: number) {
    if (index >= 0 && pending.length) result.set(index, [...(result.get(index) ?? []), ...pending]);
    pending = [];
  }
  messages.forEach((message, index) => {
    if (message.role === "user") { flush(assistant); assistant = -1; }
    if (message.role === "assistant") { assistant = index; flush(index); }
    if (message.role !== "tool") return;
    const reference = approvalReferenceFromResult(Array.isArray(message.content) ? { content: message.content } : message.content);
    if (!reference || seen.has(reference)) return;
    seen.add(reference);
    pending.push({ id: `approval:${reference}`, kind: "approval", reference, phase: "ready", presentation: "inline", version: 1 });
  });
  flush(assistant);
  return result;
}
