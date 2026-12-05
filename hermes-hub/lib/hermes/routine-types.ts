/** Actual scheduler records; never inferred from task titles. */
export type ScheduledRoutine = {
  id: string;
  profile?: string;
  installationId?: string | null;
  name: string;
  /** Owner-authored Hub metadata; independent of the scheduler's prompt. */
  description?: string;
  scheduleKind: "cron" | "interval";
  scheduleDisplay: string;
  enabled: boolean;
  deliveryTarget: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunOk: boolean | null;
};

export type RoutineRuntime = {
  runtimeId: string;
  runtimeName: string;
  profile?: string;
  installationId?: string | null;
  agentName?: string;
  canAdd?: boolean;
  available: boolean;
  error: string | null;
  canToggle: boolean;
  /** The scheduler can trigger a job on its next tick (`hermes cron run`). */
  canRun: boolean;
  /** The scheduler can delete a job (`hermes cron remove`). */
  canRemove: boolean;
  canEditDescription?: boolean;
  routines: ScheduledRoutine[];
};

export type RoutineCatalog = { runtimes: RoutineRuntime[]; checkedAt: string };

/** Scheduler output has no historical outcome envelope; a saved file is not proof of success. */
export type RoutineOutputRun = { id: string; at: string | null; localTime?: string };
export type RoutineOutputHistory = {
  routineId: string;
  profile?: string;
  installationId?: string | null;
  runs: RoutineOutputRun[];
  selectedRun: (RoutineOutputRun & { body: string; truncated: boolean }) | null;
  limit: number;
};
