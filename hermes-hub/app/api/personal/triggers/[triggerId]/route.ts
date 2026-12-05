import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { recordAuditEvent } from "@/lib/hermes/audit";
import {
  enqueuePersonalOp,
  PersonalRuntimeError,
  TRIGGER_NAME_PATTERN,
} from "@/lib/hermes/personal-runtime";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownTrigger(triggerId: string) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("personal_triggers")
    .select("id,name,status")
    .eq("id", triggerId)
    .maybeSingle();
  if (error || !data) return { supabase, trigger: null } as const;
  return { supabase, trigger: { id: String(data.id), name: String(data.name), status: String(data.status) } } as const;
}

/**
 * `disable` stops the Hub relay immediately (fires are rejected at ingress);
 * `enable` resumes it; `test` replays the runtime's own test payload through
 * the subscription and reports inline via the op result.
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ triggerId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { triggerId } = await context.params;
    if (!UUID.test(triggerId)) {
      return NextResponse.json({ error: "Unknown trigger." }, { status: 404 });
    }
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const action = body.action;
    if (action !== "enable" && action !== "disable" && action !== "test") {
      return NextResponse.json({ error: "Unsupported trigger action." }, { status: 400 });
    }
    const { supabase, trigger } = await ownTrigger(triggerId);
    if (!trigger) return NextResponse.json({ error: "Unknown trigger." }, { status: 404 });

    if (action === "test") {
      if (!TRIGGER_NAME_PATTERN.test(trigger.name)) {
        return NextResponse.json({ error: "This trigger is malformed." }, { status: 422 });
      }
      const opId = await enqueuePersonalOp(supabase, identity, {
        opKind: "trigger_test",
        platform: "webhook",
        request: { trigger_id: trigger.id, name: trigger.name },
      });
      return NextResponse.json({ opId, status: "queued" }, { status: 202 });
    }

    const nextStatus = action === "enable" ? "active" : "disabled";
    if (trigger.status === "pending" && action === "enable") {
      return NextResponse.json({ error: "This trigger is still being set up." }, { status: 409 });
    }
    const { error } = await supabase
      .from("personal_triggers")
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq("id", triggerId);
    if (error) {
      return NextResponse.json({ error: "The trigger could not be updated." }, { status: 502 });
    }
    void recordAuditEvent({
      actorId: identity.userId,
      actorType: "user",
      eventType: action === "enable" ? "trigger.enabled" : "trigger.disabled",
      metadata: { name: trigger.name },
      objectId: triggerId,
      objectType: "personal_trigger",
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
    });
    return NextResponse.json({ status: nextStatus });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The trigger could not be updated." }, { status: 502 });
  }
}

/** Remove the container-side subscription, then the definition (fires cascade). */
export async function DELETE(
  _request: Request,
  context: { params: Promise<{ triggerId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { triggerId } = await context.params;
    if (!UUID.test(triggerId)) {
      return NextResponse.json({ error: "Unknown trigger." }, { status: 404 });
    }
    const { supabase, trigger } = await ownTrigger(triggerId);
    if (!trigger) return NextResponse.json({ error: "Unknown trigger." }, { status: 404 });

    if (TRIGGER_NAME_PATTERN.test(trigger.name)) {
      // Best effort: if this enqueue races another in-flight trigger op the
      // deletion still proceeds — an orphaned subscription is unreachable
      // (loopback-only) and harmless.
      try {
        await enqueuePersonalOp(supabase, identity, {
          opKind: "trigger_remove",
          platform: "webhook",
          request: { name: trigger.name },
        });
      } catch {
        // Deliberately swallowed; see above.
      }
    }
    const { error } = await supabase.from("personal_triggers").delete().eq("id", triggerId);
    if (error) {
      return NextResponse.json({ error: "The trigger could not be deleted." }, { status: 502 });
    }
    void recordAuditEvent({
      actorId: identity.userId,
      actorType: "user",
      eventType: "trigger.deleted",
      metadata: { name: trigger.name },
      objectId: triggerId,
      objectType: "personal_trigger",
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
    });
    return NextResponse.json({ status: "deleted" });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The trigger could not be deleted." }, { status: 502 });
  }
}
