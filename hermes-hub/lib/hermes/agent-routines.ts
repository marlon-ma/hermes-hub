import "server-only";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

/** A row of the `runtime_agent_routines` mirror — the runtime's own cron
 *  scheduler as the worker last synced it. Structurally a superset of
 *  `ScheduleRoutine`, which is what the schedule card consumes. */
export type RuntimeRoutine = {
  id: string;
  runtime_id: string;
  routine_id: string;
  name: string;
  schedule_kind: "cron" | "interval";
  schedule_display: string;
  enabled: boolean;
  delivery_target: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_ok: boolean | null;
  synced_at: string;
};

function tokens(value: string): string[] {
  return value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Every hint token appears in the routine name → the routine belongs to this
 *  agent. Same linkage rule as the cron outbox (`cron-outbox.ts`), so the two
 *  surfaces agree about which schedule is whose. */
function matchesHint(routineName: string, hint: string): boolean {
  const nameTokens = new Set(tokens(routineName));
  const hintTokens = tokens(hint);
  return hintTokens.length > 0 && hintTokens.every((token) => nameTokens.has(token));
}

/**
 * The live scheduler rows for one agent, from the `runtime_agent_routines`
 * mirror the worker syncs out of each container's own cron store.
 *
 * This is the *actual* schedule; the agent page's `schedule` prop is the
 * registration manifest — what the owner asked for. Showing both is what makes
 * drift between them visible at all. Never throws: a missing mirror is
 * supporting information, not a page failure.
 */
export async function getAgentRoutines(
  identity: DashboardIdentity,
  hint: string,
): Promise<RuntimeRoutine[]> {
  if (!hasSupabaseConfig || !hint.trim()) return [];
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("runtime_agent_routines")
      .select(
        "id,runtime_id,routine_id,name,schedule_kind,schedule_display,enabled," +
        "delivery_target,next_run_at,last_run_at,last_run_ok,synced_at",
      )
      .eq("organization_id", identity.organizationId)
      .order("name");
    if (error || !data) return [];
    const rows = data as unknown as RuntimeRoutine[];
    return rows.filter(
      (routine) =>
        (routine.schedule_kind === "cron" || routine.schedule_kind === "interval") &&
        matchesHint(routine.name, hint),
    );
  } catch {
    return [];
  }
}
