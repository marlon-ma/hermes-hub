import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export async function PATCH(request: Request, context: { params: Promise<{ profileId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { profileId } = await context.params;
    const body = await request.json() as Record<string, unknown>;
    if (body.action !== "complete_auth") {
      return NextResponse.json({ error: "Unsupported profile action." }, { status: 400 });
    }
    const supabase = await createClient();
    const { error } = await supabase.rpc("complete_browser_profile_auth", { target_profile_id: profileId });
    if (error) return NextResponse.json({ error: error.message }, { status: 403 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "Browser profile could not be updated." }, { status: 502 });
  }
}
