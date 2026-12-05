import { NextResponse } from "next/server";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTION_TO_STATUS = {
  approve: "approved",
  reject: "rejected",
  request_changes: "needs_changes",
} as const;

type ReviewAction = keyof typeof ACTION_TO_STATUS;

// Only these two source states may be reviewed; the DB grant and RLS on
// company_learning_candidates permit exactly the columns updated below.
const REVIEWABLE = ["submitted", "needs_changes"] as const;

export async function PATCH(
  request: Request,
  context: { params: Promise<{ candidateId: string }> },
) {
  try {
    const identity = await requireCompanyBrainOperator();
    const { candidateId } = await context.params;
    if (!UUID.test(candidateId)) {
      return NextResponse.json({ error: "This candidate no longer exists." }, { status: 404 });
    }

    const body = (await request.json()) as Record<string, unknown>;
    const action = body.action;
    if (action !== "approve" && action !== "reject" && action !== "request_changes") {
      return NextResponse.json({ error: "Choose approve, reject, or request changes." }, { status: 400 });
    }
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (note.length > 2000) {
      return NextResponse.json({ error: "Keep the note under 2,000 characters." }, { status: 400 });
    }
    if (action === "request_changes" && !note) {
      return NextResponse.json({ error: "Add a note describing the changes to request." }, { status: 400 });
    }
    const toStatus = ACTION_TO_STATUS[action as ReviewAction];

    const supabase = await createClient();

    // Read current state first: it gives us from_status for the review row and
    // lets us tell a deleted candidate (404) apart from one that was already
    // reviewed (409) when the guarded update below matches no rows.
    const { data: current, error: currentError } = await supabase
      .from("company_learning_candidates")
      .select("id,status")
      .eq("id", candidateId)
      .eq("organization_id", identity.organizationId)
      .maybeSingle();
    if (currentError) {
      return NextResponse.json({ error: "Review could not be saved. Reload to see the current status." }, { status: 502 });
    }
    if (!current) {
      return NextResponse.json({ error: "This candidate no longer exists." }, { status: 404 });
    }
    if (current.status !== "submitted" && current.status !== "needs_changes") {
      return NextResponse.json({ error: "This candidate was already reviewed." }, { status: 409 });
    }
    const fromStatus = current.status;

    // The status filter is the concurrency gate: a second reviewer who already
    // moved the row out of a reviewable state leaves this matching zero rows.
    const now = new Date().toISOString();
    const { data: updated, error: updateError } = await supabase
      .from("company_learning_candidates")
      .update({
        status: toStatus,
        review_note: note || null,
        reviewed_by: identity.userId,
        reviewed_at: now,
        updated_at: now,
      })
      .eq("id", candidateId)
      .eq("organization_id", identity.organizationId)
      .in("status", REVIEWABLE)
      .select("id,status,review_note,reviewed_at")
      .maybeSingle();
    if (updateError) {
      return NextResponse.json({ error: "Review could not be saved. Reload to see the current status." }, { status: 502 });
    }
    if (!updated) {
      return NextResponse.json({ error: "This candidate was already reviewed." }, { status: 409 });
    }

    // Append an immutable review row (the submitter can read it via RLS).
    const { error: reviewError } = await supabase
      .from("company_learning_reviews")
      .insert({
        organization_id: identity.organizationId,
        candidate_id: candidateId,
        actor_user_id: identity.userId,
        from_status: fromStatus,
        to_status: toStatus,
        note: note || null,
      });
    if (reviewError) {
      return NextResponse.json({ error: "Review could not be saved. Reload to see the current status." }, { status: 502 });
    }

    // The company_learning_reviews row inserted above IS the durable audit
    // record for this decision (actor, from/to status, note), readable by the
    // submitter and admins under RLS. A public.audit_events row is deliberately
    // not written here: `authenticated` has no INSERT on that table (it is
    // system-authored, migration 20260806171114), so the write would only fail
    // silently and imply a trail that isn't there.

    return NextResponse.json({ candidate: updated });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Review could not be saved. Reload to see the current status." }, { status: 502 });
  }
}
