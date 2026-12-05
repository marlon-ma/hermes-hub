/**
 * Durable task-run history as the office gateway serves it (activity.list on
 * the hub office adapter, OFFICE_UNIFIED=1). The adapter proxies the runtime
 * worker bridge, which reads the runtime's own kanban store — so these rows
 * survive page reloads, unlike the in-session lifecycle log the audit panel
 * captured on its own before.
 */

import type { RunOutcomeKind, RunRecord, RunTriggerKind } from "@/features/office/hooks/useRunLog";

export type HubActivityRun = {
  id: string;
  taskId: string;
  runRef: number | null;
  title: string;
  assignee: string | null;
  status: string;
  outcome: RunOutcomeKind;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  sessionId: string | null;
};

/** Bridge rows carry a "task" trigger chip; live session rows keep their own. */
export type HistoryRunTrigger = RunTriggerKind | "task";

/** One audit-log row: a live session run or a durable bridge run. */
export type HistoryRun = Omit<RunRecord, "trigger"> & {
  trigger: HistoryRunTrigger;
  source: "session" | "hub";
  taskTitle: string | null;
};

const asString = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

const normalizeRow = (value: unknown): HubActivityRun | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = asString(record.id);
  const taskId = asString(record.taskId);
  const title = asString(record.title);
  if (!id || !taskId || !title) return null;
  return {
    id,
    taskId,
    runRef: Number.isInteger(record.runRef) ? (record.runRef as number) : null,
    title,
    assignee: asString(record.assignee),
    status: asString(record.status) ?? "unknown",
    outcome: record.outcome === "ok" || record.outcome === "error" ? record.outcome : null,
    error: asString(record.error),
    startedAt: asString(record.startedAt),
    finishedAt: asString(record.finishedAt),
    sessionId: asString(record.sessionId),
  };
};

/** activity.list result → durable rows; malformed rows are dropped, not crashed on. */
export const normalizeHubActivity = (value: unknown): HubActivityRun[] => {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const rows = Array.isArray(record?.activity) ? record.activity : [];
  return rows.map(normalizeRow).filter((row): row is HubActivityRun => row !== null);
};

const hubRunToHistoryRun = (run: HubActivityRun): HistoryRun | null => {
  const startedAt = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
  // A row with no parseable start cannot be placed on the timeline.
  if (!Number.isFinite(startedAt)) return null;
  const endedAt = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
  return {
    runId: `hub:${run.id}`,
    agentId: run.assignee ?? "",
    agentName: run.assignee ?? "Unassigned",
    startedAt,
    endedAt: Number.isFinite(endedAt) ? endedAt : null,
    outcome: run.outcome,
    trigger: "task",
    source: "hub",
    taskTitle: run.title,
  };
};

/**
 * The audit log's merged view: the durable bridge feed plus the in-session
 * lifecycle log, newest first. Durable rows win — a session record whose run
 * id matches a durable row's gateway session id is the same execution seen
 * twice, and only the durable copy renders.
 */
export const mergeRunHistory = (
  sessionRuns: RunRecord[],
  hubRuns: HubActivityRun[],
): HistoryRun[] => {
  const durable = hubRuns
    .map(hubRunToHistoryRun)
    .filter((run): run is HistoryRun => run !== null);
  const claimedSessions = new Set<string>();
  for (const run of hubRuns) {
    if (run.sessionId) claimedSessions.add(run.sessionId);
  }
  const session: HistoryRun[] = sessionRuns
    .filter((run) => !claimedSessions.has(run.runId))
    .map((run) => ({ ...run, source: "session", taskTitle: null }));
  return [...durable, ...session].sort((left, right) => right.startedAt - left.startedAt);
};
