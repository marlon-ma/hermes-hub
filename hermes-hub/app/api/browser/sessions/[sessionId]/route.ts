import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIONS = new Set(["pause", "resume", "takeover", "cancel"]);

export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { sessionId } = await params;
    if (!UUID.test(sessionId)) return NextResponse.json({ error: "Invalid browser session." }, { status: 400 });
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("browser_actions")
      .select("id,action,args,status,result,error_code,error_message,created_at,started_at,completed_at")
      .eq("browser_session_id", sessionId)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) return NextResponse.json({ error: error.message }, { status: 403 });
    return NextResponse.json({ actions: data ?? [] });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Browser actions could not be loaded." }, { status: 502 });
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { sessionId } = await params;
    const body = await request.json() as Record<string, unknown>;
    const action = typeof body.action === "string" ? body.action : "";
    if (!UUID.test(sessionId) || !ACTIONS.has(action)) return NextResponse.json({ error: "Invalid browser session control." }, { status: 400 });
    const supabase = await createClient();
    const { error } = await supabase.rpc("control_browser_session", { target_action: action, target_session_id: sessionId });
    if (error) return NextResponse.json({ error: error.message }, { status: 403 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Browser session could not be updated." }, { status: 502 });
  }
}
