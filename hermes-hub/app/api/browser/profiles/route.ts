import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const body = await request.json() as Record<string, unknown>;
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const trustDomain = typeof body.trustDomain === "string" ? body.trustDomain.trim() : "";
    if (!displayName || displayName.length > 80 || !trustDomain || trustDomain.length > 255) {
      return NextResponse.json({ error: "Add a profile name and a valid sign-in domain." }, { status: 400 });
    }
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("create_browser_profile", {
      target_display_name: displayName,
      target_organization_id: identity.organizationId,
      target_trust_domain: trustDomain,
    });
    if (error || !data) return NextResponse.json({ error: error?.message ?? "Profile could not be created." }, { status: 403 });
    return NextResponse.json({ profileId: data }, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "Profile could not be created." }, { status: 502 });
  }
}
