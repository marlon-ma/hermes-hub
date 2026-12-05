/**
 * Client-safe Kanban types and pure helpers.
 *
 * `kanban.ts` is `server-only` (it reads Supabase), so a client component like
 * the task board cannot import from it. The shapes and the pure functions that
 * both sides need live here instead; `kanban.ts` re-exports them so existing
 * server imports of `@/lib/hermes/kanban` keep working unchanged.
 */

/**
 * `scheduled` is absent from the published docs but reported by
 * `hermes kanban stats` on the live runtime.
 */
export type KanbanStatus =
  | "review" | "unknown" | "triage" | "todo" | "scheduled" | "ready" | "running" | "done" | "blocked" | "archived";

export type KanbanBlockKind = "needs_input" | "capability" | "transient" | "dependency";

/** One execution attempt of a task, mirrored from the board's task_runs. */
export type KanbanRun = {
  runRef: number;
  /** The Hermes profile (agent) that executed this run, when the CLI reports it. */
  profile?: string | null;
  status: string;
  outcome: string | null;
  error: string | null;
  summary: string | null;
  /** Structured handoff facts (changed_files / verification / decisions). */
  metadata?: Record<string, unknown> | null;
  startedAt: string | null;
  finishedAt: string | null;
};

/** A file the agent attached to a card (under kanban/attachments/<task>/). */
export type TaskAttachment = {
  name: string;
  size: number;
  modifiedAt: string | null;
};

export type KanbanTask = {
  /** Native activation run marker; completed planning is not a deliverable. */
  swarmPlanning?: boolean;
  board?: string;
  assignee: string | null;
  attachments: TaskAttachment[];
  blockKind: KanbanBlockKind | null;
  /** The blocker in the blocker's own words, from the card's event stream.
   *  Null for a card that is not blocked, or blocked without a stated reason. */
  blockReason: string | null;
  completedAt: string | null;
  consecutiveFailures: number;
  createdAt: string | null;
  id: string;
  lastFailureError: string | null;
  lastHeartbeatAt: string | null;
  priority: number;
  result: string | null;
  /** Latest completed run's summary, shipped in the live board snapshot so
   *  the drawer's Result renders instantly without a per-open container read. */
  latestSummary?: string | null;
  /** Execution attempts, newest first. Empty until the runs mirror has synced. */
  runs?: KanbanRun[];
  /** The runtime this task lives on — the handle a comment/unblock/archive targets. */
  runtimeId: string;
  /**
   * The session the card was created from, stamped by `kanban_create` inside
   * the runtime. `slack_personal_*` cards came in over Slack and answer their
   * thread automatically when they finish; `hub_*` cards came from dashboard
   * chat; null means the CLI, a cron, or an older runtime.
   */
  sessionId: string | null;
  startedAt: string | null;
  status: KanbanStatus;
  /** Unmodified native state, including states this Hub version does not recognize. */
  nativeStatus?: string;
  /** Task ids this card waits on (task_links parent→child, read live from the
   *  container). Absent on the Supabase-mirror fallback path. */
  parents?: string[];
  /** Task ids fanned out under this card. Same live source as `parents`. */
  children?: string[];
  /** When this row's mirror entry was last written by the worker. Lets the
   *  board surface a stale runtime instead of silently showing fewer tasks. */
  syncedAt: string | null;
  title: string;
};

export type KanbanBoard = {
  board?: string;
  /** False when the mirror has never been written for this runtime. */
  available: boolean;
  message?: string;
  /** When the worker last synced. Null means it never has. */
  syncedAt: string | null;
  tasks: KanbanTask[];
  /** Non-archived rows in the mirror — the full count, not the page's cap. */
  totalCount?: number;
  /** Archived rows in the mirror, shown on demand. */
  archivedCount?: number;
  /** True when the requested window ends before the mirror does. */
  hasMore?: boolean;
  /** Per-runtime board version from the worker; the live stream reports
   *  changes against these. Absent on the Supabase-mirror fallback path. */
  versions?: Record<string, number>;
};

/** A workspace a person can hand a task to. */
export type TaskRuntime = {
  runtimeId: string;
  displayName: string;
  workspaceMode: "company" | "personal";
  isDefault: boolean;
};

/** One comment on a card's thread, mirrored from the board. */
export type KanbanComment = {
  author: string | null;
  body: string;
  createdAt: string | null;
};

/** One entry in a card's event stream (claimed / blocked / completed / …). */
export type KanbanEvent = {
  kind: string;
  /** Bounded by the worker; oversized payloads arrive as { summary: … }. */
  payload?: Record<string, unknown>;
  runId: number | null;
  createdAt: string | null;
};

/** Everything the drawer needs beyond the board row, fetched on open. */
export type KanbanDetail = {
  runtimeId?: string;
  taskId?: string;
  board?: string;
  nativeStatus?: string;
  /** The card's spec, as written at creation (markdown). Read from the
   *  container DB; null for a card created without a body. */
  body?: string | null;
  runs: KanbanRun[];
  comments: KanbanComment[];
  events: KanbanEvent[];
  /** Worker-log tail for a running card (company runtimes only). */
  logTail: string | null;
  /** Why a card is blocked, read live from the container's event stream. */
  blockKind?: KanbanBlockKind | null;
  blockReason?: string | null;
  /** Dependency edges from `kanban show --json` (parents this card waits on,
   *  children fanned out under it). */
  parents?: string[];
  children?: string[];
};

/** A profile the board can assign work to, mirrored from the runtime. */
export type KanbanAssignee = {
  runtimeId: string;
  name: string;
  /** Per-status task counts from `hermes kanban assignees --json`. */
  counts: Record<string, number>;
};

export const KANBAN_STATUSES = new Set<KanbanStatus>([
  "review", "unknown", "archived", "blocked", "done", "ready", "running", "scheduled", "todo", "triage",
]);
export const KANBAN_BLOCK_KINDS = new Set<KanbanBlockKind>([
  "capability", "dependency", "needs_input", "transient",
]);

/** Column order for the board, mirrors the Kanban status flow. */
export const KANBAN_COLUMNS: KanbanStatus[] = [
  "triage", "todo", "ready", "running", "review", "blocked", "unknown", "done",
];

export const KANBAN_STATUS_LABELS: Record<KanbanStatus, string> = {
  review: "In review", unknown: "Unrecognized state", archived: "Archived", blocked: "Blocked", done: "Done", ready: "Ready",
  running: "In progress", scheduled: "Scheduled", todo: "Todo", triage: "Triage",
};

/** Events the drawer renders with a human label. Unknown kinds fall back to
 *  the raw kind, so an upstream rename can't blank the timeline. */
export const KANBAN_EVENT_LABELS: Record<string, string> = {
  review: "In review", unknown: "Unrecognized state", archived: "Archived", blocked: "Blocked", claimed: "Claimed",
  commented: "Commented", completed: "Completed", created: "Created",
  gave_up: "Gave up", heartbeat: "Heartbeat", promoted: "Promoted",
  protocol_violation: "Protocol violation", scheduled: "Scheduled",
  spawn_failed: "Worker spawn failed", unblocked: "Unblocked",
};

/** Tasks a given assignee owns, newest first. */
export function tasksForAssignee(board: KanbanBoard, assignee: string): KanbanTask[] {
  const wanted = assignee.toLowerCase();
  return board.tasks.filter((task) => task.assignee?.toLowerCase() === wanted);
}

/** Only an explicit request for input needs a person; retries and runtime issues do not. */
export function needsAttention(task: KanbanTask): boolean {
  return (task.status === "blocked" || (task.status === "triage" && !!task.blockReason))
    && task.blockKind === "needs_input";
}

/**
 * A recurring job folded to one board row. The Step-5 cron pattern mints a new
 * card per scheduled run under a *stable title* (the date lives in the
 * idempotency key), so "same runtime + assignee + title" identifies the series.
 * Without this fold a daily agent grows the board by one row per day, forever.
 */
export type KanbanSeries = {
  /** The newest card — its status is the series' current state. */
  latest: KanbanTask;
  /** Earlier cards of the same job, newest first. Empty for one-off tasks. */
  history: KanbanTask[];
};

function seriesKey(task: KanbanTask): string {
  return `${task.runtimeId}\u0000${task.board ?? "default"}\u0000${(task.assignee ?? "").toLowerCase()}\u0000${task.title.trim().toLowerCase()}`;
}

function newestFirst(left: KanbanTask, right: KanbanTask): number {
  return (right.createdAt ?? "").localeCompare(left.createdAt ?? "");
}

/** Fold tasks into series (input order is not assumed; output history is newest first). */
export function groupRecurringTasks(tasks: KanbanTask[]): KanbanSeries[] {
  const buckets = new Map<string, KanbanTask[]>();
  for (const task of tasks) {
    const key = seriesKey(task);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(task);
    else buckets.set(key, [task]);
  }
  return [...buckets.values()].map((bucket) => {
    const sorted = [...bucket].sort(newestFirst);
    return { latest: sorted[0], history: sorted.slice(1) };
  });
}

export type TaskOrigin = "slack" | "hub" | "agent";

/** Where the card came from, derived from the session id it was created under. */
export function taskOrigin(task: Pick<KanbanTask, "sessionId">): TaskOrigin | null {
  if (!task.sessionId) return null;
  if (task.sessionId.startsWith("slack_personal_")) return "slack";
  if (task.sessionId.startsWith("hub_")) return "hub";
  return "agent";
}

export const TASK_ORIGIN_LABELS: Record<TaskOrigin, string> = {
  agent: "From an agent",
  hub: "From the Hub",
  slack: "From Slack",
};
