import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { ConnectionBrokerError, runPrivateLifecycleControl } from "@/lib/hermes/connection-broker";
import {
  allowedLifecycleActions,
  LIFECYCLE_ACTION_STATUS,
  parseLifecycleControl,
} from "@/lib/hermes/lifecycle-control";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * PATCH { action: pause | resume | archive | delete }
 *
 * Pause/resume flip the profile's cron; archive (Retire) also archives its
 * board cards and retires the definition so it leaves the directory — the
 * profile, memory, and task history stay inside the runtime untouched. Resume
 * from Retired brings it back. Delete is permanent and only reachable from
 * Retired: the runtime removes the whole profile (config, keys, memories,
 * sessions, skills, cron) with upstream's own profile delete, then the hub
 * drops the installation (cascading browser policies, presence, peer
 * messages, A2A tokens) and, when nothing else installs it, the definition
 * (cascading versions and share grants).
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    const identity = await requireDashboardIdentity();
    const { agentId } = await params;
    if (!UUID.test(agentId)) return NextResponse.json({ error: "Invalid Agent." }, { status: 400 });

    const body = (await request.json()) as Record<string, unknown>;
    const control = parseLifecycleControl(body);
    if (!control) return NextResponse.json({ error: "Unknown lifecycle action." }, { status: 400 });

    // RLS already scopes installation updates to the owner (owner_user_id =
    // auth.uid()); the explicit filters keep the mutation honest if that policy
    // ever changes, and prove ownership before we touch the definition.
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("agent_installations")
      .select("id,status,profile,runtime_id")
      .eq("agent_definition_id", agentId)
      .eq("organization_id", identity.organizationId)
      .eq("owner_user_id", identity.userId)
      .maybeSingle();
    if (error) return NextResponse.json({ error: error.message || "This Agent could not be updated." }, { status: 403 });
    if (!data) return NextResponse.json({ error: "You do not own this Agent." }, { status: 403 });

    const currentStatus = typeof data.status === "string" ? data.status : "";
    if (!allowedLifecycleActions(currentStatus).includes(control.action)) {
      return NextResponse.json(
        {
          error: control.action === "delete"
            ? "Retire this agent first; only a retired agent can be deleted."
            : "That action is not available for this agent right now.",
        },
        { status: 409 },
      );
    }

    await runPrivateLifecycleControl({
      action: control.action,
      identity,
      installationId: data.id,
      installationRuntimeId: data.runtime_id,
      profile: data.profile,
    });

    if (control.action === "delete") {
      // The installation goes first: agent_installations → agent_definitions
      // is `on delete restrict`, so the definition only follows when this was
      // its last installation (a shared agent someone else still runs keeps
      // its definition, retired).
      const { error: installationError } = await supabase
        .from("agent_installations")
        .delete()
        .eq("id", data.id)
        .eq("organization_id", identity.organizationId)
        .eq("owner_user_id", identity.userId);
      if (installationError) {
        return NextResponse.json(
          { error: "The runtime removed this agent, but its Hub record could not be deleted. Reload and try again." },
          { status: 502 },
        );
      }
      const { error: definitionError } = await supabase
        .from("agent_definitions")
        .delete()
        .eq("id", agentId)
        .eq("organization_id", identity.organizationId)
        .eq("owner_user_id", identity.userId);
      // A restrict violation (other installations) or an RLS miss (not a
      // personal_agent) leaves the definition archived, which is correct.
      return NextResponse.json({ status: "deleted", definitionRemoved: !definitionError });
    }

    const status = LIFECYCLE_ACTION_STATUS[control.action];
    const { data: updated, error: updateError } = await supabase
      .from("agent_installations")
      .update({ status })
      .eq("id", data.id)
      .eq("organization_id", identity.organizationId)
      .eq("owner_user_id", identity.userId)
      .select("status")
      .maybeSingle();
    if (updateError || !updated) return NextResponse.json({ error: updateError?.message || "This Agent could not be updated." }, { status: 403 });

    // Archiving also retires the definition so it leaves the dashboard; the
    // profile, memory, and task history stay inside the runtime untouched.
    // Resuming a retired agent publishes it again so it returns to the
    // directory.
    if (control.action === "archive" || currentStatus === "archived") {
      const { error: definitionError } = await supabase
        .from("agent_definitions")
        .update({ lifecycle_status: control.action === "archive" ? "archived" : "published" })
        .eq("id", agentId)
        .eq("organization_id", identity.organizationId)
        .eq("owner_user_id", identity.userId);
      if (definitionError) return NextResponse.json({ error: definitionError.message || "This Agent could not be updated." }, { status: 403 });
    }

    return NextResponse.json({ status: updated.status });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof ConnectionBrokerError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "This Agent could not be updated." }, { status: 502 });
  }
}
