import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

// Member-authed on purpose: RLS ("members view released brain items") already
// scopes rows to the active release, and the RPC runs SECURITY INVOKER, so
// this route adds no authority — it only shapes the response.
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";
    if (query.length < 2) {
      return NextResponse.json({ error: "Enter at least two characters to search." }, { status: 400 });
    }
    if (query.length > 200) {
      return NextResponse.json({ error: "Keep the search under 200 characters." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("search_company_brain_knowledge", {
      search_query: query,
      target_organization_id: identity.organizationId,
    });
    if (error) {
      return NextResponse.json({ error: "Knowledge search is unavailable right now." }, { status: 502 });
    }

    const items = (data ?? []).map((row: Record<string, unknown>) => ({
      id: row.item_id,
      kind: row.item_kind,
      title: row.title,
      snippet: row.snippet,
      releaseVersion: row.release_version,
      approvedAt: row.approved_at,
    }));
    if (items.length === 0) {
      return NextResponse.json({
        items: [],
        message: "No approved knowledge matches. Ask Stack can still research it live.",
      });
    }
    return NextResponse.json({ items });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Knowledge search is unavailable right now." }, { status: 502 });
  }
}
