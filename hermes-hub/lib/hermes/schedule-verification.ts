/**
 * Does the schedule the manifest promises actually exist in the runtime?
 *
 * The manifest deliberately records the *requested* IANA timezone while the
 * runtime scheduler stores a bare UTC expression — that split is what makes
 * drift computable here. Rows come from the runtime_agent_routines mirror
 * (RoutinesSync reads the scheduler's own jobs.json); this module only compares.
 *
 * Pure and client-safe. The known-live failure modes this must catch:
 * deliver=origin (always fails on a Hub-provisioned runtime) and a UTC
 * expression that no longer matches the requested local time.
 */

import { clockTime, convertCronToUtc, cronEquals, parseCron } from "@/lib/hermes/cron-phrase";

/** The mirror columns this module needs — a subset of runtime_agent_routines. */
export type ScheduleRoutine = {
  routine_id: string;
  name: string;
  schedule_kind: string;
  schedule_display: string;
  enabled: boolean;
  delivery_target: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_ok: boolean | null;
  synced_at: string;
};

export type ScheduleVerification =
  /** The mirror has never synced for this runtime — manifest-only view. */
  | { state: "unverified" }
  /** A runtime job matches the manifest converted to UTC for the current offset. */
  | { state: "verified"; routine: ScheduleRoutine }
  /** A matching job exists but its expression is too complex to compare precisely. */
  | { state: "present"; routine: ScheduleRoutine }
  /** The runtime runs at a different UTC time than the manifest asks for. */
  | {
      state: "drift";
      routine: ScheduleRoutine;
      /** "09:00" — what the owner asked for, in the manifest timezone. */
      requestedLocal: string | null;
      /** "07:00" — where that lands in UTC right now. */
      expectedUtc: string | null;
      /** "08:00" — where the runtime actually fires, in UTC. */
      actualUtc: string | null;
    }
  /** Manifest has a cron but the runtime has no matching job at all. */
  | { state: "missing" }
  /** The job exists but delivers to "origin", which always fails. */
  | { state: "delivery_misconfigured"; routine: ScheduleRoutine };

function tokens(value: string): string[] {
  return value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Every hint token appears in the routine name → the job belongs to this agent. */
function matchesHint(routineName: string, hint: string): boolean {
  const nameTokens = new Set(tokens(routineName));
  const hintTokens = tokens(hint);
  return hintTokens.length > 0 && hintTokens.every((token) => nameTokens.has(token));
}

/**
 * The routine belonging to this agent: name-token match first (same rule as the
 * cron outbox reader), falling back to "the only scheduled job there is".
 */
export function matchRoutine(routines: ScheduleRoutine[], hint: string): ScheduleRoutine | null {
  const cronRoutines = routines.filter((routine) => routine.schedule_kind === "cron");
  return (
    cronRoutines.find((routine) => matchesHint(routine.name, hint))
    ?? (cronRoutines.length === 1 ? cronRoutines[0] : null)
  );
}

/** "HH:MM" a cron expression fires at, when its fields are plain integers. */
function fireTime(expression: string): string | null {
  const fields = parseCron(expression);
  return fields ? clockTime(fields) : null;
}

export function verifySchedule(
  cron: { expression: string; timezone: string },
  routines: ScheduleRoutine[] | null,
  agentHint: string,
  now: Date = new Date(),
): ScheduleVerification {
  // null means the mirror has never written a row for this runtime: absence of
  // evidence, not evidence of absence. An empty array means the runtime truly
  // has no scheduled jobs.
  if (routines === null) return { state: "unverified" };

  const routine = matchRoutine(routines, agentHint);
  if (!routine) return { state: "missing" };

  // "origin" delivery always fails on a Hub-provisioned runtime (HTTP
  // request/response has nothing to push to) — surface it before anything
  // else, because a perfectly-timed job that discards its output is worse
  // than a drifted one.
  if ((routine.delivery_target ?? "").trim().toLowerCase() === "origin") {
    return { state: "delivery_misconfigured", routine };
  }

  const expectedUtc = convertCronToUtc(cron.expression, cron.timezone, now);
  if (expectedUtc === null) {
    // Too complex to convert (steps, ranges, unknown zone). Equality of the raw
    // expressions is still meaningful when the manifest was written in UTC.
    return cronEquals(cron.expression, routine.schedule_display)
      ? { state: "verified", routine }
      : { state: "present", routine };
  }
  if (cronEquals(expectedUtc, routine.schedule_display)) {
    return { state: "verified", routine };
  }
  return {
    state: "drift",
    routine,
    requestedLocal: fireTime(cron.expression),
    expectedUtc: fireTime(expectedUtc),
    actualUtc: fireTime(routine.schedule_display),
  };
}
