import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

/** Queue acknowledgement is not completion. Read only this person's requested operations. */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const ids = [...new Set((new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean))];
    if (!ids.length || ids.length > 50 || ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
      return NextResponse.json({ error: "Provide up to 50 valid operation ids." }, { status: 400 });
    }
    const supabase = await createClient();
    const { data, error } = await supabase.from("runtime_agent_task_ops")
      .select("id, status, error, result, created_task_id")
      .eq("organization_id", identity.organizationId)
      .eq("requested_by", identity.userId)
      .in("id", ids);
    if (error) return NextResponse.json({ error: "Could not check task actions. Retrying." }, { status: 502 });
    return NextResponse.json({ operations: data ?? [] }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Could not check task actions. Retrying." }, { status: 502 });
  }
}
