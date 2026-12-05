import "server-only";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { canManageCompanyBrain } from "@/lib/hermes/company-brain-access";
import { createClient } from "@/lib/supabase/server";
import { readRoutineOutput } from "@/lib/hermes/routine-output";
import type { RoutineCatalog, ScheduledRoutine } from "@/lib/hermes/routine-types";

const BRIDGE_URL = (process.env.HERMES_WORKER_BRIDGE_URL ?? "http://127.0.0.1:8788").replace(/\/+$/, "");
const BRIDGE_TOKEN = process.env.HERMES_HUB_BRIDGE_TOKEN ?? "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RoutineAccessError extends Error {
  constructor(message: string, public status = 502) { super(message); }
}

type RoutineInput = { runtimeId: string; installationId?: string | null; routineId: string };
type Scope = { profile: string; installationId: string | null; agentName: string; canControl: boolean };
type Runtime = { runtimeId: string; displayName: string; workspaceMode: "personal" | "company" };
async function accessibleRuntimes(identity: DashboardIdentity): Promise<Runtime[]> {
  const db = await createClient();
  const { data, error } = await db.from("runtime_workspace_access").select("runtime_id,workspace_mode,display_name")
    .eq("organization_id", identity.organizationId).eq("enabled", true);
  if (error) throw new RoutineAccessError("Workspace access could not be checked. Please retry.", 503);
  return (data ?? []).map((row: { runtime_id: unknown; workspace_mode: unknown; display_name: unknown }) => {
    if (typeof row.runtime_id !== "string" || !UUID.test(row.runtime_id) || (row.workspace_mode !== "personal" && row.workspace_mode !== "company")) throw new RoutineAccessError("Workspace access returned incomplete data.");
    return { runtimeId: row.runtime_id, workspaceMode: row.workspace_mode, displayName: typeof row.display_name === "string" ? row.display_name : row.workspace_mode };
  });
}
async function mayControl(identity: DashboardIdentity, runtime: Runtime): Promise<boolean> {
  if (runtime.workspaceMode === "company") return canManageCompanyBrain(identity);
  const db = await createClient();
  const { data, error } = await db.from("runtime_instances").select("id")
    .eq("id", runtime.runtimeId).eq("organization_id", identity.organizationId).eq("user_id", identity.userId).eq("workspace_mode", "personal").maybeSingle();
  return !error && Boolean(data);
}

async function profiles(runtimeId: string): Promise<Scope[]> {
  const db = await createClient();
  const { data, error } = await db.rpc("list_runtime_routine_profiles", { target_runtime_id: runtimeId });
  if (error || !Array.isArray(data)) throw new RoutineAccessError("Agent schedule permissions could not be loaded.", 503);
  const seen = new Set<string>();
  return data.map((row): Scope => {
    if (!row || typeof row.profile !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(row.profile)
      || typeof row.display_name !== "string" || typeof row.can_control !== "boolean"
      || (row.profile === "default" ? row.installation_id !== null : typeof row.installation_id !== "string" || !UUID.test(row.installation_id))
      || seen.has(row.profile)) throw new RoutineAccessError("Agent schedule permissions returned an invalid source.", 503);
    seen.add(row.profile);
    return { profile: row.profile, installationId: row.installation_id, agentName: row.display_name, canControl: row.can_control };
  });
}

async function resolveScope(identity: DashboardIdentity, input: { runtimeId: string; installationId?: string | null }, control: boolean): Promise<Runtime & Scope> {
  if (!UUID.test(input.runtimeId) || (input.installationId != null && !UUID.test(input.installationId))) throw new RoutineAccessError("Invalid schedule source.", 400);
  const runtime = (await accessibleRuntimes(identity)).find((entry) => entry.runtimeId === input.runtimeId);
  if (!runtime || (control && !await mayControl(identity, runtime))) throw new RoutineAccessError("You do not have permission to manage this runtime's schedules.", 403);
  const scope = (await profiles(runtime.runtimeId)).find((entry) => entry.installationId === (input.installationId ?? null));
  if (!scope || (control && !scope.canControl)) throw new RoutineAccessError("You do not have permission to use this Agent's schedules.", 403);
  return { ...runtime, ...scope };
}

async function bridge(runtimeId: string, body?: Record<string, unknown>, profile = "default") {
  if (!BRIDGE_TOKEN) throw new RoutineAccessError("The scheduler connection is unavailable.", 503);
  const url = new URL(`${BRIDGE_URL}/v1/routines`);
  if (!body) { url.searchParams.set("runtime_id", runtimeId); url.searchParams.set("profile", profile); }
  const response = await fetch(url, {
    cache: "no-store", signal: AbortSignal.timeout(body ? 45_000 : 15_000),
    headers: { Authorization: `Bearer ${BRIDGE_TOKEN}`, "Content-Type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify({ ...body, profile }) } : {}),
  });
  const payload = await response.json().catch(() => null) as { routines?: unknown[]; ops?: { patch?: string[]; run?: boolean; remove?: boolean; add?: boolean }; routine?: Record<string, unknown>; profile?: string; ok?: boolean; removed?: boolean } | null;
  if (!response.ok || !payload) throw new RoutineAccessError("The scheduler could not be reached. Your last loaded schedules are kept.", 502);
  return payload;
}

async function snapshot(runtimeId: string, profile = "default", installationId: string | null = null) {
  const data = await bridge(runtimeId, undefined, profile);
  if (data.profile != null && data.profile !== profile) throw new RoutineAccessError("The scheduler returned a different source.");
  if (!Array.isArray(data.routines)) throw new RoutineAccessError("The scheduler returned no schedule list.");
  const routines = data.routines.map((value): ScheduledRoutine => {
    if (!value || typeof value !== "object") throw new RoutineAccessError("The scheduler returned an invalid schedule.");
    const row = value as Record<string, unknown>;
    if ((row.profile ?? "default") !== profile) throw new RoutineAccessError("The scheduler returned a different profile.");
    if (typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(row.id) || typeof row.name !== "string" || (row.scheduleKind !== "cron" && row.scheduleKind !== "interval") || typeof row.scheduleDisplay !== "string" || typeof row.enabled !== "boolean") throw new RoutineAccessError("The scheduler returned an incomplete schedule.");
    const timestamp = (field: string) => {
      const input = row[field];
      if (input == null) return null;
      if (typeof input !== "string" || !Number.isFinite(Date.parse(input))) throw new RoutineAccessError("The scheduler returned an invalid run time.");
      return input;
    };
    if (row.lastRunOk != null && typeof row.lastRunOk !== "boolean") throw new RoutineAccessError("The scheduler returned an invalid outcome.");
    if (row.deliveryTarget != null && typeof row.deliveryTarget !== "string") throw new RoutineAccessError("The scheduler returned an invalid delivery target.");
    return { id: row.id, profile, installationId, name: row.name, scheduleKind: row.scheduleKind, scheduleDisplay: row.scheduleDisplay, enabled: row.enabled, deliveryTarget: row.deliveryTarget as string | null ?? null, nextRunAt: timestamp("nextRunAt"), lastRunAt: timestamp("lastRunAt"), lastRunOk: row.lastRunOk as boolean | null ?? null };
  });
  return {
    routines,
    canToggle: Array.isArray(data.ops?.patch) && data.ops.patch.includes("enabled"),
    canRun: data.ops?.run === true,
    canRemove: data.ops?.remove === true,
    canAdd: data.ops?.add === true,
  };
}

async function routineDescriptions(runtimeId: string, profile = "default"): Promise<Map<string, string>> {
  const db = await createClient();
  const { data, error } = await db.rpc(profile === "default" ? "list_runtime_routines" : "list_runtime_profile_routines", { target_runtime_id: runtimeId, ...(profile === "default" ? {} : { target_profile: profile }) });
  if (error || !Array.isArray(data)) throw new RoutineAccessError("Routine descriptions could not be loaded. Please retry.");
  const descriptions = new Map<string, string>();
  for (const row of data) {
    if (!row || typeof row.routine_id !== "string" || typeof row.description !== "string" || [...row.description].length > 600 || descriptions.has(row.routine_id)) {
      throw new RoutineAccessError("The Hub returned an invalid routine description.");
    }
    descriptions.set(row.routine_id, row.description);
  }
  return descriptions;
}

export async function getRuntimeRoutines(identity: DashboardIdentity): Promise<RoutineCatalog> {
  const runtimes = await accessibleRuntimes(identity);
  const groups = await Promise.all(runtimes.map(async (runtime) => {
    const unavailable = (scope?: Scope) => ({ runtimeId: runtime.runtimeId, runtimeName: runtime.displayName, profile: scope?.profile ?? "default", installationId: scope?.installationId ?? null, agentName: scope?.agentName ?? "Default", routines: [], canEditDescription: false, canToggle: false, canRun: false, canRemove: false, canAdd: false, available: false, error: "Schedules could not be loaded for this source." });
    let scopes: Scope[];
    try { scopes = await profiles(runtime.runtimeId); } catch { return [unavailable()]; }
    const runtimeControl = await mayControl(identity, runtime).catch(() => false);
    return Promise.all(scopes.map(async (scope) => {
      try {
        const [data, descriptions] = await Promise.all([snapshot(runtime.runtimeId, scope.profile, scope.installationId), routineDescriptions(runtime.runtimeId, scope.profile)]);
        const control = runtimeControl && scope.canControl;
        return { runtimeId: runtime.runtimeId, runtimeName: runtime.displayName, profile: scope.profile, installationId: scope.installationId, agentName: scope.agentName, ...data, routines: data.routines.map((routine) => ({ ...routine, description: descriptions.get(routine.id) ?? "" })), canEditDescription: control, canToggle: data.canToggle && control, canRun: data.canRun && control, canRemove: data.canRemove && control, canAdd: data.canAdd && control, available: true, error: null };
      } catch { return unavailable(scope); }
    }));
  }));
  return { checkedAt: new Date().toISOString(), runtimes: groups.flat() };
}

export async function setRuntimeRoutineEnabled(identity: DashboardIdentity, input: RoutineInput & { enabled: boolean }): Promise<ScheduledRoutine> {
  if (!UUID.test(input.runtimeId) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.routineId) || typeof input.enabled !== "boolean") {
    throw new RoutineAccessError("Invalid schedule request.", 400);
  }
  const runtime = await resolveScope(identity, input, true);
  const before = await snapshot(runtime.runtimeId, runtime.profile, runtime.installationId);
  if (!before.canToggle) throw new RoutineAccessError("This runtime does not support pausing or resuming schedules.", 409);
  if (!before.routines.some((entry) => entry.id === input.routineId)) throw new RoutineAccessError("This schedule is no longer available.", 404);
  await bridge(runtime.runtimeId, { runtime_id: runtime.runtimeId, routine_id: input.routineId, op: "patch", enabled: input.enabled }, runtime.profile);
  // The worker supports only pause/resume. Verify its store after the write;
  // a success echo alone cannot establish that the requested state persisted.
  const after = await snapshot(runtime.runtimeId, runtime.profile, runtime.installationId);
  const confirmed = after.routines.find((entry) => entry.id === input.routineId);
  if (!confirmed || confirmed.enabled !== input.enabled) throw new RoutineAccessError("The schedule change could not be confirmed. Refresh before retrying.");
  return confirmed;
}

const ROUTINE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Change only the Hub's display metadata; never pass descriptions to cron edit. */
export async function setRuntimeRoutineDescription(identity: DashboardIdentity, input: RoutineInput & { description: string }): Promise<ScheduledRoutine> {
  if (!UUID.test(input.runtimeId) || !ROUTINE_ID.test(input.routineId) || typeof input.description !== "string" || [...input.description].length > 600) {
    throw new RoutineAccessError("Invalid routine description. Use at most 600 characters.", 400);
  }
  const runtime = await resolveScope(identity, input, true);
  const current = await snapshot(runtime.runtimeId, runtime.profile, runtime.installationId);
  const routine = current.routines.find((entry) => entry.id === input.routineId);
  if (!routine) throw new RoutineAccessError("This schedule is no longer available.", 404);
  const db = await createClient();
  const { data, error } = await db.rpc(runtime.profile === "default" ? "set_runtime_routine_description" : "set_runtime_profile_routine_description", {
    ...(runtime.profile === "default" ? {} : { target_profile: runtime.profile }),
    target_runtime_id: runtime.runtimeId,
    target_routine_id: input.routineId,
    target_description: input.description,
  });
  if (error) {
    if (error.code === "42501") throw new RoutineAccessError("You do not have permission to edit this description.", 403);
    if (error.code === "P0002") throw new RoutineAccessError("This routine is not available. Refresh schedules before retrying.", 404);
    throw new RoutineAccessError("The description could not be saved. Please retry.");
  }
  if (!data || data.routine_id !== input.routineId || (runtime.profile !== "default" && data.profile !== runtime.profile) || data.description !== input.description) throw new RoutineAccessError("The description change could not be confirmed. Refresh before retrying.");
  return { ...routine, description: data.description };
}

/** Trigger a schedule on the scheduler's next tick. The outcome lands in the
 *  run history like any scheduled run; this only asks for it. */
export async function runRuntimeRoutine(identity: DashboardIdentity, input: RoutineInput): Promise<ScheduledRoutine> {
  if (!UUID.test(input.runtimeId) || !ROUTINE_ID.test(input.routineId)) throw new RoutineAccessError("Invalid schedule request.", 400);
  const runtime = await resolveScope(identity, input, true);
  const before = await snapshot(runtime.runtimeId, runtime.profile, runtime.installationId);
  if (!before.canRun) throw new RoutineAccessError("This runtime cannot trigger schedules by hand.", 409);
  const routine = before.routines.find((entry) => entry.id === input.routineId);
  if (!routine) throw new RoutineAccessError("This schedule is no longer available.", 404);
  await bridge(runtime.runtimeId, { runtime_id: runtime.runtimeId, routine_id: input.routineId, op: "run" }, runtime.profile);
  return routine;
}

/** Delete a schedule from the runtime scheduler. Its past runs stay in history. */
export async function removeRuntimeRoutine(identity: DashboardIdentity, input: RoutineInput): Promise<void> {
  if (!UUID.test(input.runtimeId) || !ROUTINE_ID.test(input.routineId)) throw new RoutineAccessError("Invalid schedule request.", 400);
  const runtime = await resolveScope(identity, input, true);
  const before = await snapshot(runtime.runtimeId, runtime.profile, runtime.installationId);
  if (!before.canRemove) throw new RoutineAccessError("This runtime cannot delete schedules.", 409);
  if (!before.routines.some((entry) => entry.id === input.routineId)) throw new RoutineAccessError("This schedule is no longer available.", 404);
  await bridge(runtime.runtimeId, { runtime_id: runtime.runtimeId, routine_id: input.routineId, op: "remove" }, runtime.profile);
  // Verify the store after the write, as the enabled patch does.
  const after = await snapshot(runtime.runtimeId, runtime.profile, runtime.installationId);
  if (after.routines.some((entry) => entry.id === input.routineId)) throw new RoutineAccessError("The schedule could not be removed. Refresh before retrying.");
}

/** Read only the caller's authorized scheduler entry; never resolve output by a name hint. */
export async function getRuntimeRoutineOutput(identity: DashboardIdentity, input: RoutineInput & { runId?: string }) {
  if (!UUID.test(input.runtimeId) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.routineId) || (input.runId !== undefined && !/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.md$/.test(input.runId))) throw new RoutineAccessError("Invalid routine output request.", 400);
  const runtime = await resolveScope(identity, input, false);
  // The host outbox is private data. Personal reads require its owner; company
  // reads require the existing company operator grant, just like control.
  if (!runtime || !await mayControl(identity, runtime)) throw new RoutineAccessError("You do not have permission to read this runtime's scheduled output.", 403);
  const db = await createClient();
  const { data: retained, error } = await db.from("runtime_cron_sources").select("runtime_id,profile,job_id")
    .eq("runtime_id", runtime.runtimeId).eq("profile", runtime.profile).eq("job_id", input.routineId).maybeSingle();
  if (error) throw new RoutineAccessError("Scheduled history permissions could not be checked.", 503);
  if (!retained) {
    // A newly created native job may precede the worker's metadata sync.
    const current = await snapshot(runtime.runtimeId, runtime.profile, runtime.installationId);
    if (!current.routines.some((routine) => routine.id === input.routineId)) throw new RoutineAccessError("This schedule is no longer available.", 404);
  } else if (retained.runtime_id !== runtime.runtimeId || retained.profile !== runtime.profile || retained.job_id !== input.routineId) {
    throw new RoutineAccessError("Scheduled history returned a different source.", 503);
  }
  return { ...await readRoutineOutput(runtime.runtimeId, input.routineId, input.runId, runtime.profile), installationId: runtime.installationId, profile: runtime.profile };
}

/** Native create, followed by an exact ID and profile read-back. No automatic retry. */
export async function createRuntimeRoutine(identity: DashboardIdentity, input: { runtimeId: string; installationId?: string | null; name: string; schedule: string; prompt: string; deliver?: string }): Promise<ScheduledRoutine> {
  if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 120
    || typeof input.schedule !== "string" || !input.schedule.trim() || input.schedule.length > 64
    || typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 4000
    || (input.deliver !== undefined && (typeof input.deliver !== "string" || input.deliver.length > 64))) throw new RoutineAccessError("Provide a name, schedule, and task instructions within the size limits.", 400);
  const scope = await resolveScope(identity, input, true);
  const before = await snapshot(scope.runtimeId, scope.profile, scope.installationId);
  if (!before.canAdd) throw new RoutineAccessError("This runtime does not support creating routines.", 409);
  const result = await bridge(scope.runtimeId, { runtime_id: scope.runtimeId, op: "add", name: input.name.trim(), schedule: input.schedule.trim(), prompt: input.prompt.trim(), ...(input.deliver ? { deliver: input.deliver } : {}) }, scope.profile);
  const id = result.routine?.id;
  if (typeof id !== "string" || before.routines.some((routine) => routine.id === id) || (result.routine?.profile ?? "default") !== scope.profile) throw new RoutineAccessError("The new routine could not be confirmed. Refresh before creating another.");
  const after = await snapshot(scope.runtimeId, scope.profile, scope.installationId);
  const confirmed = after.routines.find((routine) => routine.id === id);
  if (!confirmed || confirmed.name !== input.name.trim() || confirmed.scheduleDisplay !== input.schedule.trim()) throw new RoutineAccessError("The new routine could not be confirmed. Refresh before creating another.");
  return confirmed;
}
