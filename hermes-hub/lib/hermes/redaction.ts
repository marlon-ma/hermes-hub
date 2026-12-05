// Shared by two features that move private content into a place other people
// can read: company-learning submissions and project sharing.
//
// The patterns themselves live in lib/redaction-patterns.ts, which is
// client-safe (no "server-only") so the publish dialog can preview EXACTLY
// what the server will store — one pattern list, two callers, zero drift.
// This module keeps the transcript-level helper used by conversation sharing.

import { redactContent, type RedactionResult } from "@/lib/redaction-patterns";

export { redactContent };
export type { RedactionResult };

export type MessageRedaction = {
  detected: number;
  messages: { content: string; role: "assistant" | "user" }[];
  /** 0-based indexes of the messages that tripped a pattern, so the share
   *  dialog can point at them instead of just showing a count. */
  positions: number[];
};

/** Runs detection across a whole transcript. Returns both the redacted copy and
 *  the original, so the caller can offer the choice rather than impose it. */
export function redactMessages(
  messages: { content: string; role: "assistant" | "user" }[],
): MessageRedaction {
  let detected = 0;
  const positions: number[] = [];
  const redacted = messages.map((message, index) => {
    const result = redactContent(message.content);
    if (result.replacements > 0) {
      detected += result.replacements;
      positions.push(index);
    }
    return { content: result.redacted, role: message.role };
  });
  return { detected, messages: redacted, positions };
}
