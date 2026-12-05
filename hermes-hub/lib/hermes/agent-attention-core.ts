import { needsAttention, type KanbanTask } from "./kanban-types.ts";

/**
 * The pure half of agent-attention: chip and activity decisions over a task
 * list. Kept server-only-free so `node --test` can exercise it; the loader in
 * ./agent-attention.ts re-exports everything here.
 */

export type AgentAttentionChip = {
  kind: "stopped" | "needs_you" | "failing" | "schedule";
  label: string;
};

/** The circuit breaker on the live runtime trips at this many failures. */
const FAILURE_LIMIT = 2;

/** Pure chip decision for one agent's tasks + schedule state. */
export function attentionChip(tasks: KanbanTask[], scheduleIssue: boolean): AgentAttentionChip | null {
  const active = tasks.filter((task) => task.status !== "archived");
  if (active.some((task) => task.consecutiveFailures >= FAILURE_LIMIT)) {
    return { kind: "stopped", label: "Stopped" };
  }
  if (active.some(needsAttention)) {
    return { kind: "needs_you", label: "Needs you" };
  }
  if (active.some((task) => task.consecutiveFailures >= 1)) {
    return { kind: "failing", label: "Failing" };
  }
  if (scheduleIssue) {
    return { kind: "schedule", label: "Schedule broken" };
  }
  return null;
}

/** "What did it do last, and how much is still on its plate" for one card. */
export type AgentActivity = {
  lastCompletedAt: string | null;
  lastCompletedTitle: string | null;
  /** Non-archived cards that are not done yet. */
  openCount: number;
};

/** Pure activity rollup over the same tasks the chip is computed from. */
export function agentActivity(tasks: KanbanTask[]): AgentActivity {
  let lastCompletedAt: string | null = null;
  let lastCompletedTitle: string | null = null;
  let lastCompletedMs = Number.NEGATIVE_INFINITY;
  let openCount = 0;
  for (const task of tasks) {
    if (task.status === "archived") continue;
    if (task.status !== "done") {
      openCount += 1;
      continue;
    }
    if (!task.completedAt) continue;
    const ms = Date.parse(task.completedAt);
    if (Number.isNaN(ms) || ms <= lastCompletedMs) continue;
    lastCompletedMs = ms;
    lastCompletedAt = task.completedAt;
    lastCompletedTitle = task.title;
  }
  return { lastCompletedAt, lastCompletedTitle, openCount };
}
