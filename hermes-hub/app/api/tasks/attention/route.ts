import { NextResponse } from "next/server";
import { needsPerson } from "@/lib/hermes/board-sections";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { previewAgentTasks } from "@/lib/hermes/preview-fixtures";
import { getWorkerBoard } from "@/lib/hermes/worker-bridge";

/**
 * How many cards need a person right now (an explicit input request).
 * Feeds the count beside "Tasks" in the sidebar. The board read is the
 * worker's in-memory snapshot, so this is cheap enough to refresh on focus.
 */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const boardScope = new URL(request.url).searchParams.get("board") ?? "default";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const tasks = previewMode ? previewAgentTasks("saad") : (await getWorkerBoard(identity, boardScope)).tasks;
    return NextResponse.json({ count: tasks.filter(needsPerson).length });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ count: 0 });
  }
}
