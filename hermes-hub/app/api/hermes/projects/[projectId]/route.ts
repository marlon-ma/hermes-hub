import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { getSharedProject } from "@/lib/hermes/shared-projects";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Reads a shared project's transcript from Postgres. No runtime is involved —
 *  that is the whole point of the design. RLS decides visibility, so a caller
 *  without a live grant gets the same 404 as one asking for a made-up id. */
export async function GET(
  _request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    await requireDashboardIdentity();
    const { projectId } = await context.params;
    if (!UUID.test(projectId)) {
      return NextResponse.json({ error: "Invalid project." }, { status: 400 });
    }
    const project = await getSharedProject(projectId);
    if (!project) {
      return NextResponse.json({ error: "This project is not available." }, { status: 404 });
    }
    if (!previewMode) {
      // Receipt (phase 2): first open stamps the caller's own grant. The RPC
      // no-ops for the owner and for org-wide grants; failure is decoration.
      const supabase = await createClient();
      await supabase.rpc("mark_shared_project_viewed", { target_project_id: projectId })
        .then(() => undefined, () => undefined);
    }
    return NextResponse.json(project, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Saad could not load this project." }, { status: 502 });
  }
}
