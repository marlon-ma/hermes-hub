/**
 * The unified notification rail's event vocabulary, shared between the
 * settings card (client), the rules API, and the bell. The worker keeps its
 * own copy of DEFAULT_ENABLED_KINDS in runtime-worker/personal_notifier.py —
 * change them together.
 *
 * 'daily_digest' is deliberately NOT listed here: the database CHECK
 * constraints still accept it (kept permissive on purpose — see the
 * 20260807 integration review, S5), but there is no producer that ever
 * enqueues a daily_digest notification, so it was a toggle with no effect
 * either way. Don't re-add it to this list without shipping the producer
 * first — see docs/COVERAGE_LEDGER.md follow-ups for the tracked gap.
 */

export const NOTIFICATION_KINDS = [
  "task_blocked_needs_input",
  "agent_run_failed",
  "agent_run_completed",
  "approval_pending",
  "project_shared",
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const NOTIFICATION_KIND_COPY: Record<NotificationKind, string> = {
  agent_run_completed: "Agent run completed",
  agent_run_failed: "Agent run failed",
  approval_pending: "Approval waiting",
  project_shared: "Project shared with you",
  task_blocked_needs_input: "Agent needs your input",
};

/** Kinds that notify with no explicit rule row — opt-in beats noise.
 *  project_shared is on by default: an arrival nobody hears about defeats
 *  the share. */
export const DEFAULT_ENABLED_KINDS: ReadonlySet<NotificationKind> = new Set([
  "task_blocked_needs_input",
  "agent_run_failed",
  "project_shared",
]);

export function isNotificationKind(value: unknown): value is NotificationKind {
  return typeof value === "string" && (NOTIFICATION_KINDS as readonly string[]).includes(value);
}
