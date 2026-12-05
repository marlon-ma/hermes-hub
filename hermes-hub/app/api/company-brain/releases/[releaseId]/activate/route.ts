import { NextResponse } from "next/server";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// draft -> first activation ('apply'); failed/retired -> re-materialise a
// previous or repaired version ('rollback'). 'approved' means a job is already
// in flight and 'active' is already live — both are 409s, not errors.
const ACTIVATABLE = ["draft", "failed", "retired"] as const;

export async function POST(
  _request: Request,
  context: { params: Promise<{ releaseId: string }> },
) {
  try {
    const identity = await requireCompanyBrainOperator();
    const { releaseId } = await context.params;
    if (!UUID.test(releaseId)) {
      return NextResponse.json({ error: "This release no longer exists." }, { status: 404 });
    }

    const supabase = await createClient();
    const { data: release, error: releaseError } = await supabase
      .from("company_brain_releases")
      .select("id,version,status")
      .eq("id", releaseId)
      .eq("organization_id", identity.organizationId)
      .maybeSingle();
    if (releaseError) {
      return NextResponse.json({ error: "The release could not be activated." }, { status: 502 });
    }
    if (!release) {
      return NextResponse.json({ error: "This release no longer exists." }, { status: 404 });
    }
    if (release.status === "active") {
      return NextResponse.json({ error: "This release is already live." }, { status: 409 });
    }
    if (!ACTIVATABLE.includes(release.status as (typeof ACTIVATABLE)[number])) {
      return NextResponse.json({ error: "A release is already being applied." }, { status: 409 });
    }

    const { data: inflight, error: inflightError } = await supabase
      .from("company_config_jobs")
      .select("id")
      .eq("organization_id", identity.organizationId)
      .in("status", ["queued", "running"])
      .filter("request->>kind", "eq", "brain_release")
      .limit(1);
    if (inflightError) {
      return NextResponse.json({ error: "The release could not be activated." }, { status: 502 });
    }
    if (inflight && inflight.length > 0) {
      return NextResponse.json({ error: "A release is already being applied." }, { status: 409 });
    }

    const { data: shared } = await supabase
      .from("organization_runtime_instances")
      .select("runtime_id")
      .eq("organization_id", identity.organizationId)
      .eq("workspace_mode", "company")
      .maybeSingle();
    if (!shared?.runtime_id) {
      return NextResponse.json({ error: "Company Brain runtime is not ready." }, { status: 503 });
    }

    // The currently live release (if any) is retired by the worker only after
    // the new content is safely inside the container.
    const { data: active } = await supabase
      .from("company_brain_releases")
      .select("id")
      .eq("organization_id", identity.organizationId)
      .eq("status", "active")
      .neq("id", release.id)
      .maybeSingle();

    // The status filter is the concurrency gate against a double activation.
    const now = new Date().toISOString();
    const { data: approved, error: approveError } = await supabase
      .from("company_brain_releases")
      .update({ status: "approved", approved_by: identity.userId, approved_at: now, updated_at: now })
      .eq("id", release.id)
      .in("status", [...ACTIVATABLE])
      .select("id")
      .maybeSingle();
    if (approveError || !approved) {
      return NextResponse.json({ error: "A release is already being applied." }, { status: 409 });
    }

    const { error: jobError } = await supabase.from("company_config_jobs").insert({
      organization_id: identity.organizationId,
      runtime_id: shared.runtime_id,
      operation: release.status === "draft" ? "apply" : "rollback",
      request: {
        schema_version: 1,
        kind: "brain_release",
        release_id: release.id,
        version: release.version,
        retire_release_id: active?.id ?? null,
        // Provenance for the item frontmatter: the person whose activation
        // shipped this content into the runtime.
        approved_by_name: identity.email,
      },
      created_by: identity.userId,
    });
    if (jobError) {
      // Undo the approval so the release stays activatable instead of being
      // stuck in 'approved' with no job to land it.
      await supabase
        .from("company_brain_releases")
        .update({ status: release.status, updated_at: new Date().toISOString() })
        .eq("id", release.id)
        .eq("status", "approved");
      return NextResponse.json({ error: "The release could not be activated." }, { status: 502 });
    }

    void recordAuditEvent({
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
      actorType: "user",
      actorId: identity.userId,
      eventType: "company_brain.release.activation_requested",
      objectType: "company_brain_release",
      objectId: release.id,
      metadata: { version: release.version, operation: release.status === "draft" ? "apply" : "rollback" },
    });

    return NextResponse.json({ status: "queued", version: release.version }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The release could not be activated." }, { status: 502 });
  }
}
