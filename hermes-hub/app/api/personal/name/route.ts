import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

/**
 * PATCH /api/personal/name — rename the caller's personal agent. Written
 * through the admin client (personal_agent_setups has no owner UPDATE
 * policy; the route still scopes to the caller's own row).
 */
export async function PATCH(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const body = (await request.json()) as { name?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 40) {
      return NextResponse.json({ error: "Choose a name between 1 and 40 characters." }, { status: 400 });
    }
    const admin = createAdminClient();
    const { error } = await admin
      .from("personal_agent_setups")
      .update({ display_name: name, updated_at: new Date().toISOString() })
      .eq("user_id", identity.userId);
    if (error) {
      return NextResponse.json({ error: "The name could not be saved." }, { status: 502 });
    }
    return NextResponse.json({ displayName: name });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The name could not be saved." }, { status: 502 });
  }
}
