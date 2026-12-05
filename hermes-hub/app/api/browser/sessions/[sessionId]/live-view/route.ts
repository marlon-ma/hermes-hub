import { NextResponse } from "next/server";
import { browserViewAccessAllowed, mintBrowserViewTicket } from "@/lib/browser-live-view";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export async function GET(_request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const identity = await requireDashboardIdentity();
    const { sessionId } = await params;
    const secret = process.env.BROWSER_LIVEVIEW_SECRET ?? "";
    const origin = new URL(process.env.BROWSER_PUBLIC_VIEW_BASE_URL ?? "");
    if (origin.protocol !== "https:" || origin.username || origin.password || secret.length < 32) throw new Error("unconfigured");
    const supabase = await createClient();
    const { data, error } = await supabase.from("browser_sessions")
      .select("id,owner_user_id,organization_id,provider,provider_session_id,status,expires_at")
      .eq("id", sessionId).eq("owner_user_id", identity.userId).eq("organization_id", identity.organizationId).maybeSingle();
    if (error || !browserViewAccessAllowed(data, identity)) return NextResponse.json({ error: "This browser view is unavailable." }, { status: 403 });
    const connect = new URL("/connect", origin.origin);
    connect.searchParams.set("ticket", mintBrowserViewTicket({ sessionId, ...identity }, secret));
    return new Response(null, { status: 303, headers: { Location: connect.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Browser live view is not configured." }, { status: 503 });
  }
}
