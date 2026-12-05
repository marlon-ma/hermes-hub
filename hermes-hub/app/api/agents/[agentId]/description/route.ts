import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function PATCH(request: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { agentId: requestedAgentId } = await params;
    if (!UUID.test(requestedAgentId)) return NextResponse.json({ error: "Invalid Agent." }, { status: 400 });
    const agentId = requestedAgentId.toLowerCase();
    const body: unknown = await request.json();
    const description = body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).description : null;
    if (typeof description !== "string" || [...description.trim()].length > 600) {
      return NextResponse.json({ error: "Description must be text with at most 600 characters." }, { status: 400 });
    }

    const supabase = await createClient();
    // The RPC checks the current caller's manage permission and changes only
    // description metadata. In particular, editing cannot resume an agent.
    const { data, error } = await supabase.rpc("set_agent_description", {
      target_definition_id: agentId,
      target_description: description.trim(),
    });
    if (error) {
      if (error.code === "42501") return NextResponse.json({ error: "Agent not found." }, { status: 404 });
      if (error.code === "23514") return NextResponse.json({ error: "Description must be text with at most 600 characters." }, { status: 400 });
      return NextResponse.json({ error: "The description could not be saved. Try again." }, { status: 502 });
    }
    if (!data || data.agent_id !== agentId || typeof data.description !== "string") {
      return NextResponse.json({ error: "The description could not be saved. Try again." }, { status: 502 });
    }
    return NextResponse.json({ ...data, projection_status: "pending" }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "The description could not be saved. Try again." }, { status: 502 });
  }
}


export async function GET(_request: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { agentId } = await params;
    if (!UUID.test(agentId)) return NextResponse.json({ error: "Invalid Agent." }, { status: 400 });
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("get_agent_description_projection", { target_definition_id: agentId });
    if (error || !data || typeof data.description !== "string" || typeof data.revision !== "number" || typeof data.description_hash !== "string" || !["pending", "synced", "conflict"].includes(data.status)) return NextResponse.json({ error: "Native description confirmation unavailable." }, { status: error?.code === "42501" ? 404 : 502 });
    return NextResponse.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Native description confirmation unavailable." }, { status: 502 });
  }
}
