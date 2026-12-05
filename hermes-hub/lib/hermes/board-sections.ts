/**
 * Turns the flat task list into the shape the board reads in: what needs a
 * person, what just finished, what is in flight, and the recurring jobs kept
 * apart as a ledger. Pure and client-safe; the board and its tests share it.
 */
import { groupRecurringTasks, needsAttention, type KanbanTask } from "./kanban-types.ts";

/** Repeated task activity. This grouping does not establish a scheduler entry. */
export type RoutineSeries = {
  key: string;
  title: string;
  assignee: string | null;
  runtimeId: string;
  /** Newest card; its status is the job's current state. */
  latest: KanbanTask;
  /** Every run, newest first (includes `latest`). */
  runs: KanbanTask[];
  /** Newest completed run, when there is one. */
  lastDone: KanbanTask | null;
  /** How the newest runs went, newest first. */
  outcomes: RunOutcome[];
};

export type RunOutcome = "ok" | "failed" | "live" | "pending";

export type BoardSections = {
  needsYou: KanbanTask[];
  justFinished: KanbanTask[];
  plans: KanbanTask[];
  running: KanbanTask[];
  review: KanbanTask[];
  unknown: KanbanTask[];
  ready: KanbanTask[];
  todo: KanbanTask[];
  /** Waiting on a dependency or runtime issue, without a request for input. */
  waiting: KanbanTask[];
  routines: RoutineSeries[];
  /** Cards folded into `routines`, so counts elsewhere can say so. */
  routineRunCount: number;
};

const OUTCOME_DOTS = 7;

function time(iso: string | null | undefined): number {
  const value = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(value) ? 0 : value;
}

function lastActivity(task: KanbanTask): number {
  return Math.max(
    time(task.completedAt), time(task.startedAt), time(task.createdAt), time(task.lastHeartbeatAt),
  );
}

function byPriorityThenNewest(left: KanbanTask, right: KanbanTask): number {
  const priority = (right.priority ?? 0) - (left.priority ?? 0);
  if (priority !== 0) return priority;
  return time(right.createdAt) - time(left.createdAt);
}

function newestFinished(left: KanbanTask, right: KanbanTask): number {
  return time(right.completedAt ?? right.createdAt) - time(left.completedAt ?? left.createdAt);
}

export function runOutcome(task: KanbanTask): RunOutcome {
  if (task.status === "done") return task.lastFailureError && task.consecutiveFailures > 0 ? "failed" : "ok";
  if (task.status === "running") return "live";
  if (task.status === "blocked" || task.consecutiveFailures > 0) return "failed";
  return "pending";
}

/** Only an explicit request for input is an action for the person. */
/** Repeated native blocks move to triage; they are not ready work. */
export function isTaskWaiting(task: KanbanTask): boolean {
  return task.status === "blocked" || (task.status === "triage" && !!task.blockKind && !!task.blockReason);
}

export function initialTaskTab(task: KanbanTask): "thread" | "result" {
  return needsAttention(task) ? "thread" : "result";
}

export function needsPerson(task: KanbanTask): boolean {
  return needsAttention(task);
}

/**
 * Repeated task titles make a useful history group. A single `scheduled`
 * card can be a one-off and does not establish a recurring schedule.
 */
export function isRoutine(runs: KanbanTask[]): boolean {
  return runs.length >= 2;
}

export function sectionize(tasks: KanbanTask[]): BoardSections {
  const plans = tasks.filter(task => task.swarmPlanning && task.status !== "archived");
  const live = tasks.filter((task) => task.status !== "archived" && !task.swarmPlanning);
  const routines: RoutineSeries[] = [];
  const routineIds = new Set<string>();
  for (const series of groupRecurringTasks(live)) {
    const runs = [series.latest, ...series.history];
    if (!isRoutine(runs)) continue;
    for (const run of runs) routineIds.add(`${run.runtimeId}:${run.id}`);
    routines.push({
      key: `${series.latest.runtimeId}:${(series.latest.assignee ?? "").toLowerCase()}:${series.latest.title.trim().toLowerCase()}`,
      title: series.latest.title,
      assignee: series.latest.assignee,
      runtimeId: series.latest.runtimeId,
      latest: series.latest,
      runs,
      lastDone: runs.find((run) => run.status === "done") ?? null,
      outcomes: runs.slice(0, OUTCOME_DOTS).map(runOutcome),
    });
  }
  routines.sort((left, right) => lastActivity(right.latest) - lastActivity(left.latest));

  const oneOff = live.filter((task) => !routineIds.has(`${task.runtimeId}:${task.id}`));
  // A routine run that is waiting on a person still belongs in Needs you: the
  // ledger says "blocked", but the ask has to be in front of the owner.
  const needsYou = live.filter(needsPerson).sort((left, right) => {
    const blocked = Number(right.status === "blocked") - Number(left.status === "blocked");
    if (blocked !== 0) return blocked;
    return lastActivity(right) - lastActivity(left);
  });
  const needsYouIds = new Set(needsYou.map((task) => `${task.runtimeId}:${task.id}`));
  const rest = oneOff.filter((task) => !needsYouIds.has(`${task.runtimeId}:${task.id}`));

  return {
    needsYou,
    plans,
    justFinished: rest.filter((task) => task.status === "done").sort(newestFinished),
    review: live.filter((task) => task.status === "review").sort(byPriorityThenNewest),
    unknown: live.filter((task) => task.status === "unknown").sort(byPriorityThenNewest),
    running: rest.filter((task) => task.status === "running").sort(byPriorityThenNewest),
    ready: rest.filter((task) => task.status === "ready" || task.status === "scheduled").sort(byPriorityThenNewest),
    todo: rest.filter((task) => task.status === "todo" || (task.status === "triage" && !isTaskWaiting(task))).sort(byPriorityThenNewest),
    waiting: rest.filter(isTaskWaiting).sort(byPriorityThenNewest),
    routines,
    routineRunCount: routineIds.size,
  };
}

/** First line of a result, stripped of markdown furniture, for a card. */
export function resultSnippet(result: string | null | undefined, limit = 140): string | null {
  if (!result) return null;
  const lines = result.split("\n");
  const cleaned = (entry: string) => entry.replace(/^[#>\-*\s]+/, "").replace(/[*_`]/g, "").trim();
  // Prefer the first body line over a heading: "Pricing review" says less
  // than the sentence under it. Fall back to the heading when that is all.
  const line = lines.filter((entry) => !/^\s*#/.test(entry)).map(cleaned).find((entry) => entry.length > 0)
    ?? lines.map(cleaned).find((entry) => entry.length > 0);
  if (!line) return null;
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}
