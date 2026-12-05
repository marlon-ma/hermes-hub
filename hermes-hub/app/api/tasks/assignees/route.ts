import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getWorkerAssignees } from "@/lib/hermes/worker-bridge";

/**
 * The profiles each runtime can dispatch to, mirrored from
 * `hermes kanban assignees --json`. The create and reassign pickers use this
 * so a person picks a real profile instead of guessing at a name.
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const assignees = await getWorkerAssignees(identity);
    return NextResponse.json({ assignees });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ assignees: [] });
  }
}
