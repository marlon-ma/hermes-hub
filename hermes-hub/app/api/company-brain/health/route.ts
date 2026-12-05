import { NextResponse } from "next/server";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

// Company Base snapshot freshness for the /company-settings summary card.
// Data comes from company_runtime_health, written by the worker after every
// re-snapshot — the Hub never SSHes anywhere. RLS scopes the row to Company
// Brain operators; this route only shapes the response.
export async function GET() {
  try {
    const identity = await requireCompanyBrainOperator();
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("company_runtime_health")
      .select("refreshed_at,file_count,manifest_sha")
      .eq("organization_id", identity.organizationId)
      .eq("check_kind", "company_base")
      .maybeSingle();
    if (error) {
      return NextResponse.json({ error: "Company Base health is unavailable right now." }, { status: 502 });
    }
    if (!data) {
      // No snapshot recorded yet — the card renders this as Stale (missing).
      return NextResponse.json({ health: null });
    }
    return NextResponse.json({
      health: {
        refreshedAt: data.refreshed_at,
        fileCount: data.file_count,
        manifestSha: data.manifest_sha,
      },
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Company Base health is unavailable right now." }, { status: 502 });
  }
}
