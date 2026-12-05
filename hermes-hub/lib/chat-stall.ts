/**
 * Stall state machine for a chat turn that has produced no SSE frames.
 *
 * "active"  — recent activity, nothing to say.
 * "stalled" — no frame for a while; show the busy/queued hint. Silence is
 *             never proof that the run is safe to cancel: a long tool call can
 *             legitimately produce no semantic SSE frames for many minutes.
 */
export type StallState = "active" | "stalled";

export const STALLED_AFTER_MS = 30_000;

export function stallState(
  ageMs: number,
  stalledAfterMs: number = STALLED_AFTER_MS,
): StallState {
  if (ageMs >= stalledAfterMs) return "stalled";
  return "active";
}
