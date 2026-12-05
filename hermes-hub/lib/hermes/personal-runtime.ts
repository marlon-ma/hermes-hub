import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

/**
 * Personal runtime / persona / skills / triggers — shared server helpers.
 *
 * Everything here rides the personal_runtime_ops rail: the Hub inserts an
 * owner-scoped job row (RLS + a definer trigger resolve the runtime), the
 * runtime worker executes it inside the owner's container, and mirrors flow
 * back through worker-only definer RPCs. No route in this family ever talks
 * to the container directly.
 */

export class PersonalRuntimeError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "PersonalRuntimeError";
  }
}

export type PersonalOpKind =
  | "soul_write"
  | "skill_toggle"
  | "skill_install"
  | "trigger_create"
  | "trigger_remove"
  | "trigger_test";

export type PersonalOpRow = {
  id: string;
  opKind: PersonalOpKind;
  platform: string | null;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
};

/** The caller's own personal runtime, without touching the targets file. */
export async function resolvePersonalRuntimeId(identity: DashboardIdentity): Promise<string | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("runtime_workspace_access")
    .select("runtime_id")
    .eq("organization_id", identity.organizationId)
    .eq("workspace_mode", "personal")
    .eq("enabled", true)
    .maybeSingle();
  if (error) throw new PersonalRuntimeError("Your Personal Saad is unavailable right now.", 503);
  return data?.runtime_id ? String(data.runtime_id) : null;
}

/**
 * Enqueue one personal op. A partial unique index allows one in-flight op per
 * kind per owner, so a double-click surfaces as a friendly 409, not two racing
 * container writes.
 */
export async function enqueuePersonalOp(
  supabase: SupabaseClient,
  identity: DashboardIdentity,
  input: {
    opKind: PersonalOpKind;
    platform?: string;
    request?: Record<string, unknown>;
  },
): Promise<string> {
  const { data, error } = await supabase
    .from("personal_runtime_ops")
    .insert({
      organization_id: identity.organizationId,
      user_id: identity.userId,
      op_kind: input.opKind,
      platform: input.platform ?? null,
      request: input.request ?? {},
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") {
      throw new PersonalRuntimeError("That change is already in progress — give it a few seconds.", 409);
    }
    if (error.code === "23514") {
      // A CHECK constraint rejected this op — almost always an unsupported
      // platform/op_kind combination. Not a transient failure, so don't
      // suggest retrying.
      throw new PersonalRuntimeError("This platform isn't supported for that action.", 422);
    }
    if (error.message?.includes("not ready")) {
      throw new PersonalRuntimeError("Your Personal Saad is not ready yet.", 409);
    }
    throw new PersonalRuntimeError("The change could not be queued.", 502);
  }
  return String(data.id);
}

export async function listRecentPersonalOps(identity: DashboardIdentity): Promise<PersonalOpRow[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("personal_runtime_ops")
    .select("id,op_kind,platform,status,error_code,created_at,completed_at")
    .eq("user_id", identity.userId)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) return [];
  return (data ?? []).map((row) => ({
    id: String(row.id),
    opKind: row.op_kind as PersonalOpKind,
    platform: row.platform ?? null,
    status: row.status as PersonalOpRow["status"],
    errorCode: row.error_code ?? null,
    createdAt: String(row.created_at),
    completedAt: row.completed_at ?? null,
  }));
}

export const TRIGGER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;
export const TRIGGER_EVENTS_PATTERN = /^[a-z0-9_.,*-]{0,200}$/;
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
export const SKILL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@-]{0,128}$/;
