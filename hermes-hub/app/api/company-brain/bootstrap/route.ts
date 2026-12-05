import { NextResponse } from "next/server";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const ALLOWED_SOURCES = ["slack", "intercom", "notion", "github"] as const;
const ALLOWED_CAPS = [10, 25, 50];

// Bootstrap the Brain: delegate corpus mining to the company runtime.
// operation 'test' keeps the job inside the existing operation check
// constraint and correctly signals no-config-mutation; the worker recognises
// request.kind and hands it to BrainBootstrapMiner instead of the config
// applier. Drafted candidates land in the Learning Inbox as 'submitted' rows
// tagged source_channel='bootstrap' — human review still gates everything.
export async function POST(request: Request) {
  try {
    const identity = await requireCompanyBrainOperator();
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

    const sources = Array.isArray(body.sources)
      ? [...new Set(body.sources.filter((s): s is string => typeof s === "string"))]
      : [];
    if (sources.length === 0 || sources.some((s) => !(ALLOWED_SOURCES as readonly string[]).includes(s))) {
      return NextResponse.json({ error: "Pick at least one available source." }, { status: 400 });
    }
    const topicHint = typeof body.topicHint === "string" ? body.topicHint.trim().slice(0, 240) : "";
    const maxCandidates =
      typeof body.maxCandidates === "number" && ALLOWED_CAPS.includes(body.maxCandidates)
        ? body.maxCandidates
        : 25;

    const supabase = await createClient();
    const { data: inflight, error: inflightError } = await supabase
      .from("company_config_jobs")
      .select("id")
      .eq("organization_id", identity.organizationId)
      .in("status", ["queued", "running"])
      .filter("request->>kind", "eq", "brain_bootstrap")
      .limit(1);
    if (inflightError) {
      return NextResponse.json({ error: "Mining could not be started." }, { status: 502 });
    }
    if (inflight && inflight.length > 0) {
      return NextResponse.json({ error: "A mining run is already in progress." }, { status: 409 });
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

    const { data: job, error: jobError } = await supabase
      .from("company_config_jobs")
      .insert({
        organization_id: identity.organizationId,
        runtime_id: shared.runtime_id,
        operation: "test",
        request: {
          schema_version: 1,
          kind: "brain_bootstrap",
          sources,
          topic_hint: topicHint,
          max_candidates: maxCandidates,
        },
        created_by: identity.userId,
      })
      .select("id")
      .maybeSingle();
    if (jobError || !job) {
      return NextResponse.json({ error: "Mining could not be started." }, { status: 502 });
    }

    void recordAuditEvent({
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
      actorType: "user",
      actorId: identity.userId,
      eventType: "company_brain.bootstrap.requested",
      objectType: "company_config_job",
      objectId: job.id,
      metadata: { sources, max_candidates: maxCandidates },
    });

    return NextResponse.json({ job: { id: job.id, status: "queued" } }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Mining could not be started." }, { status: 502 });
  }
}

// Latest mining run + how many machine-drafted candidates it has produced so
// far (drafts arrive asynchronously after the job completes as 'delegated').
export async function GET() {
  try {
    const identity = await requireCompanyBrainOperator();
    const supabase = await createClient();
    const { data: job, error } = await supabase
      .from("company_config_jobs")
      .select("id,status,error_code,result,created_at,completed_at")
      .eq("organization_id", identity.organizationId)
      .filter("request->>kind", "eq", "brain_bootstrap")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: "Mining status is unavailable right now." }, { status: 502 });
    }
    if (!job) return NextResponse.json({ job: null, drafted: 0 });

    const { count } = await supabase
      .from("company_learning_candidates")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", identity.organizationId)
      .eq("source_channel", "bootstrap")
      .filter("redaction_summary->>bootstrap_job", "eq", job.id);

    return NextResponse.json({
      job: {
        id: job.id,
        status: job.status,
        errorCode: job.error_code,
        result: job.result ?? {},
        createdAt: job.created_at,
        completedAt: job.completed_at,
      },
      drafted: count ?? 0,
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Mining status is unavailable right now." }, { status: 502 });
  }
}
