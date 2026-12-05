import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getWorkerBoards } from "@/lib/hermes/worker-bridge";
import { previewMode } from "@/lib/hermes/preview";
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const result = previewMode ? { available: true, boards: [{ slug: "default", name: "Default", runtimeIds: [] }] } : await getWorkerBoards(identity);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Boards could not be loaded." }, { status: 502 });
  }
}
