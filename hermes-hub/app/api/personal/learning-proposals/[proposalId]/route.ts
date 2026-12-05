import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Resolve a pending proposal: 'submitted' after the human ran the publish
// dialog (the actual submission went through /api/company-learning/candidates
// with the human's own identity), or 'dismissed'. Either way the worker's
// cleanup pass then deletes the container-side draft file.
export async function PATCH(
  request: Request,
  context: { params: Promise<{ proposalId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { proposalId } = await context.params;
    if (!UUID.test(proposalId)) {
      return NextResponse.json({ error: "This suggestion no longer exists." }, { status: 404 });
    }
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const action = body.action === "submit" ? "submitted" : body.action === "dismiss" ? "dismissed" : null;
    if (!action) {
      return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
    }

    const supabase = await createClient();
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("personal_learning_proposals")
      .update({ status: action, resolved_at: now, updated_at: now })
      .eq("id", proposalId)
      .eq("user_id", identity.userId)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: "The suggestion could not be updated." }, { status: 502 });
    }
    if (!data) {
      return NextResponse.json({ error: "This suggestion no longer exists." }, { status: 404 });
    }
    return NextResponse.json({ status: action });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The suggestion could not be updated." }, { status: 502 });
  }
}
