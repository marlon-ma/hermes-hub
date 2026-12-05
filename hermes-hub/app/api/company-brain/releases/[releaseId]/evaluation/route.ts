import { NextResponse } from "next/server";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Shadow evaluation, skip-first: activation is shaped around a gate from day
// one so the gate can tighten later. Path A (this route) records an explicit,
// attributed skip in company_shadow_evaluations before Activate proceeds —
// "who activated without evaluation and why" is the audit trail that matters
// at pilot scale. Path B (a real suite run through company_config_jobs,
// suite v1 YAML in infra/) keeps its seam in the UI but is not built yet.
export async function POST(
  request: Request,
  context: { params: Promise<{ releaseId: string }> },
) {
  try {
    const identity = await requireCompanyBrainOperator();
    const { releaseId } = await context.params;
    if (!UUID.test(releaseId)) {
      return NextResponse.json({ error: "This release no longer exists." }, { status: 404 });
    }
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (body.action !== "skip") {
      return NextResponse.json(
        { error: "Evaluation runs are not available yet — skip with a reason to proceed." },
        { status: 400 },
      );
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > 240) {
      return NextResponse.json(
        { error: "Give a short reason (1–240 characters) for skipping the evaluation." },
        { status: 400 },
      );
    }

    const supabase = await createClient();
    const { data: release, error: releaseError } = await supabase
      .from("company_brain_releases")
      .select("id,version,status")
      .eq("id", releaseId)
      .eq("organization_id", identity.organizationId)
      .maybeSingle();
    if (releaseError) {
      return NextResponse.json({ error: "The skip could not be recorded." }, { status: 502 });
    }
    if (!release) {
      return NextResponse.json({ error: "This release no longer exists." }, { status: 404 });
    }

    const now = new Date().toISOString();
    const { data: evaluation, error: insertError } = await supabase
      .from("company_shadow_evaluations")
      .insert({
        organization_id: identity.organizationId,
        release_id: release.id,
        suite_version: "skip",
        status: "cancelled",
        report: { skip_reason: reason, skipped_by: identity.email },
        completed_at: now,
        created_by: identity.userId,
      })
      .select("id")
      .maybeSingle();
    if (insertError || !evaluation) {
      return NextResponse.json({ error: "The skip could not be recorded." }, { status: 502 });
    }

    void recordAuditEvent({
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
      actorType: "user",
      actorId: identity.userId,
      eventType: "company_brain.evaluation.skipped",
      objectType: "company_brain_release",
      objectId: release.id,
      metadata: { version: release.version, reason },
    });

    return NextResponse.json({ evaluation: { id: evaluation.id, status: "skipped" } }, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The skip could not be recorded." }, { status: 502 });
  }
}
