import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { SOURCE_COLUMNS, toSource } from "@/lib/hermes/job-hunt";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** PATCH — the only editable field from the Hub is whether the board is
 *  watched. Vendor and slug identify the board; change one and it is a
 *  different board, so add it instead. */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ sourceId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const { sourceId } = await params;
    if (!UUID.test(sourceId)) {
      return NextResponse.json({ error: "Unknown board." }, { status: 404 });
    }
    const body = (await request.json()) as Record<string, unknown>;
    if (typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "Send `enabled`." }, { status: 400 });
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("job_hunt_sources")
      .update({ enabled: body.enabled })
      .eq("id", sourceId)
      .eq("user_id", identity.userId)
      .select(SOURCE_COLUMNS)
      .maybeSingle();
    if (error) return NextResponse.json({ error: "The board could not be updated." }, { status: 502 });
    if (!data) return NextResponse.json({ error: "Unknown board." }, { status: 404 });
    return NextResponse.json({ source: toSource(data as unknown as Record<string, unknown>) });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The board could not be updated." }, { status: 502 });
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ sourceId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const { sourceId } = await params;
    if (!UUID.test(sourceId)) {
      return NextResponse.json({ error: "Unknown board." }, { status: 404 });
    }
    const supabase = await createClient();
    const { error } = await supabase
      .from("job_hunt_sources")
      .delete()
      .eq("id", sourceId)
      .eq("user_id", identity.userId);
    if (error) return NextResponse.json({ error: "The board could not be removed." }, { status: 502 });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The board could not be removed." }, { status: 502 });
  }
}
