import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { RUN_COLUMNS, toRun } from "@/lib/hermes/job-hunt";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("job_hunt_runs")
      .select(RUN_COLUMNS)
      .eq("user_id", identity.userId)
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) return NextResponse.json({ error: "Runs could not be read." }, { status: 502 });
    return NextResponse.json({
      runs: (data ?? []).map((row) => toRun(row as unknown as Record<string, unknown>)),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Runs could not be read." }, { status: 502 });
  }
}

/**
 * POST — queue a pipeline pass now. The Runtime Worker claims the row; the Hub
 * never runs a stage itself.
 *
 * One in-flight run per person: the stages read and write the same
 * applications, and two passes would double-apply. A second request returns
 * the run already in flight rather than an error, so a double-click is
 * harmless.
 */
export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const dryRun = body.dryRun === true;
    const supabase = await createClient();

    const { data: inFlight } = await supabase
      .from("job_hunt_runs")
      .select(RUN_COLUMNS)
      .eq("user_id", identity.userId)
      .in("status", ["queued", "running"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (inFlight) {
      return NextResponse.json(
        { run: toRun(inFlight as unknown as Record<string, unknown>), alreadyRunning: true },
        { status: 200 },
      );
    }

    const { data, error } = await supabase
      .from("job_hunt_runs")
      .insert({
        dry_run: dryRun,
        organization_id: identity.organizationId,
        trigger: "manual",
        user_id: identity.userId,
      })
      .select(RUN_COLUMNS)
      .single();
    if (error || !data) {
      const message = error?.message ?? "";
      if (message.includes("Personal Saad is not ready")) {
        return NextResponse.json(
          { error: "Set up My Saad first — Job Hunt runs inside your personal runtime." },
          { status: 409 },
        );
      }
      return NextResponse.json({ error: "The run could not be queued." }, { status: 502 });
    }

    void recordAuditEvent({
      actorId: identity.userId,
      actorType: "user",
      eventType: dryRun ? "job_hunt.dry_run_queued" : "job_hunt.run_queued",
      metadata: { dry_run: dryRun },
      objectId: data.id as string,
      objectType: "job_hunt_run",
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
    });

    return NextResponse.json(
      { run: toRun(data as unknown as Record<string, unknown>) },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The run could not be queued." }, { status: 502 });
  }
}
