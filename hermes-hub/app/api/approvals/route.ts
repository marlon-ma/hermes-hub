import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { previewMode } from "@/lib/hermes/preview";
import { previewApprovals } from "@/lib/hermes/preview-fixtures";

export const runtime = "nodejs";

/**
 * How many approvals are still waiting on the signed-in employee.
 *
 * Mirrors the pending, non-expired query the approvals page uses to list them
 * so the nav badge and the page never disagree. RLS already scopes rows to the
 * caller; the org/user filters keep the count off anyone else's queue.
 */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const items = new URL(request.url).searchParams.get("include") === "items";
    if (previewMode) {
      const approvals = previewApprovals();
      return NextResponse.json({ count: approvals.length, ...(items ? { approvals, preview: true } : {}) }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const supabase = await createClient();
    const { data, count, error } = await supabase
      .from("approvals")
      .select(items ? "id,action,payload_summary,status,expires_at,created_at,proposal_ref,runtime_id" : "id", { count: "exact", head: !items })
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("status", "pending")
      .gt("expires_at", new Date().toISOString())
      .order("created_at", { ascending: true });
    if (error) throw error;

    return NextResponse.json(
      { count: count ?? 0, ...(items ? { approvals: data ?? [] } : {}) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Pending approvals could not be counted." }, { status: 502 });
  }
}
