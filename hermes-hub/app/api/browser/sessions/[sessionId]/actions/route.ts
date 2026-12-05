import { NextResponse } from "next/server";
import { browserPageOffset, BROWSER_PAGE_SIZE } from "@/lib/browser-experience";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export async function GET(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  try {
    const identity = await requireDashboardIdentity();
    const { sessionId } = await context.params;
    const offset = browserPageOffset(new URL(request.url).searchParams.get("offset"));
    if (offset === null || !/^[0-9a-f-]{36}$/i.test(sessionId)) return NextResponse.json({ error: "Invalid history request." }, { status: 400 });
    const supabase = await createClient();
    const owned = await supabase.from("browser_sessions").select("id")
      .eq("id", sessionId).eq("owner_user_id", identity.userId).eq("organization_id", identity.organizationId).maybeSingle();
    if (owned.error) throw new Error("Session lookup failed");
    if (!owned.data) return NextResponse.json({ error: "Browser session not found." }, { status: 404 });
    const { data, error, count } = await supabase.from("browser_actions")
      .select("id,action,status,result,error_message,created_at", { count: "exact" })
      .eq("browser_session_id", sessionId).eq("owner_user_id", identity.userId).eq("organization_id", identity.organizationId)
      .order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + BROWSER_PAGE_SIZE - 1);
    if (error) throw error;
    return NextResponse.json({
      actions: (data ?? []).map(row => ({ id: row.id, action: row.action, status: row.status, result: row.result ?? {}, errorMessage: row.error_message, createdAt: row.created_at, args: {} })),
      total: count ?? 0, nextOffset: offset + (data?.length ?? 0), hasMore: offset + (data?.length ?? 0) < (count ?? 0),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Steps could not be loaded. Try again." }, { status: 502 });
  }
}
