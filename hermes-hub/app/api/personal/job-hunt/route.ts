import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { getJobHuntData } from "@/lib/hermes/job-hunt";

export const runtime = "nodejs";

/** GET /api/personal/job-hunt — everything the tab renders, for polling. */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    return NextResponse.json(await getJobHuntData(identity));
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Job Hunt could not be loaded." }, { status: 502 });
  }
}
