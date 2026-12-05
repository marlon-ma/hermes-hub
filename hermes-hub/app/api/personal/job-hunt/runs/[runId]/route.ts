import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { RUN_COLUMNS, toRun } from "@/lib/hermes/job-hunt";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** DELETE — cancel a run in flight. The table's transition trigger is what
 *  actually enforces "cancel and nothing else"; this is the door to it. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const { runId } = await params;
    if (!UUID.test(runId)) return NextResponse.json({ error: "Unknown run." }, { status: 404 });
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("job_hunt_runs")
      .update({ status: "cancelled", finished_at: new Date().toISOString() })
      .eq("id", runId)
      .eq("user_id", identity.userId)
      .in("status", ["queued", "running"])
      .select(RUN_COLUMNS)
      .maybeSingle();
    if (error) return NextResponse.json({ error: "The run could not be cancelled." }, { status: 502 });
    if (!data) return NextResponse.json({ error: "That run already finished." }, { status: 409 });
    return NextResponse.json({ run: toRun(data as unknown as Record<string, unknown>) });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The run could not be cancelled." }, { status: 502 });
  }
}
