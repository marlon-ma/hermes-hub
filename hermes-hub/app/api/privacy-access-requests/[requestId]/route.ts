import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function PATCH(
  request: Request,
  context: { params: Promise<{ requestId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { requestId } = await context.params;
    const body = (await request.json()) as Record<string, unknown>;
    const decision =
      body.decision === "approved" || body.decision === "denied" || body.decision === "revoked"
        ? body.decision
        : null;
    if (!UUID.test(requestId) || !decision) {
      return NextResponse.json({ error: "Invalid privacy decision." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("privacy_access_requests")
      .update({ status: decision })
      .eq("id", requestId)
      .eq("organization_id", identity.organizationId)
      .eq("subject_user_id", identity.userId)
      .select("id,status,resolved_at")
      .single();

    if (error || !data) {
      return NextResponse.json(
        { error: "This request cannot be changed or has already expired." },
        { status: 403 },
      );
    }
    return NextResponse.json({ request: data });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Privacy decision could not be saved." }, { status: 502 });
  }
}
