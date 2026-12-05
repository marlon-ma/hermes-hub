import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

/**
 * Agents the signed-in employee owns that were registered after `since`.
 *
 * The Agent setup conversation calls this after each of Hermes' turns: Hermes
 * registers the agent through the runtime's `hawala-hub` MCP server, so the
 * Hub learns about it from the database rather than from the transcript.
 */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const since = new URL(request.url).searchParams.get("since");
    const sinceDate = since ? new Date(since) : null;
    if (!sinceDate || Number.isNaN(sinceDate.getTime())) {
      return NextResponse.json({ error: "Provide `since` as an ISO timestamp." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("agent_definitions")
      .select("id,name,description,updated_at")
      .eq("organization_id", identity.organizationId)
      .eq("owner_user_id", identity.userId)
      .eq("kind", "personal_agent")
      .neq("lifecycle_status", "archived")
      .gte("updated_at", sinceDate.toISOString())
      .order("updated_at", { ascending: false })
      .limit(10);
    if (error) throw error;

    return NextResponse.json(
      {
        agents: (data ?? []).map((row) => ({
          description: row.description,
          id: row.id,
          name: row.name,
        })),
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Recent Agents could not be loaded." }, { status: 502 });
  }
}
