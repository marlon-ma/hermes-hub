const LIFECYCLE_ACTIONS = new Set(["pause", "resume", "archive", "delete"]);

export type LifecycleAction = "pause" | "resume" | "archive" | "delete";
export type LifecycleControl = { action: LifecycleAction };

export function parseLifecycleControl(body: Record<string, unknown>): LifecycleControl | null {
  const action = body.action;
  return typeof action === "string" && LIFECYCLE_ACTIONS.has(action)
    ? { action: action as LifecycleAction }
    : null;
}

/** The installation status each action leaves behind; delete leaves no row. */
export const LIFECYCLE_ACTION_STATUS: Record<Exclude<LifecycleAction, "delete">, string> = {
  archive: "archived",
  pause: "paused",
  resume: "active",
};

/**
 * Which actions an installation in `status` may take. Delete is the second
 * step after Retire, never a shortcut from a running agent: the retire step
 * pauses cron and archives the board first, so a delete only ever removes an
 * agent that has already stopped. Resume from Retired is the way back.
 */
export function allowedLifecycleActions(status: string): LifecycleAction[] {
  if (status === "archived") return ["resume", "delete"];
  if (status === "paused") return ["resume", "archive"];
  if (status === "active") return ["pause", "archive"];
  return [];
}
