import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";

export async function POST(request: Request) {
  try {
    // SHELVED: no Hermes Companion client exists, so minting real enrollment
    // tokens is disabled until one does (see components/computer-workspace.tsx
    // for the decision record). Flip COMPANION_ENROLLMENT_ENABLED=true to
    // reopen enrollment when Companion ships.
    if (process.env.COMPANION_ENROLLMENT_ENABLED !== "true") {
      return NextResponse.json({ error: "Companion enrollment is not open yet." }, { status: 501 });
    }
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (!rateLimit(`computers:${identity.userId}`, { limit: 5, windowSeconds: 3600 })) {
      return NextResponse.json({ error: "Too many attempts — try again later." }, { status: 429 });
    }
    const body = await request.json() as Record<string, unknown>;
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const platform = body.platform === "macos" || body.platform === "windows" || body.platform === "linux" ? body.platform : "";
    if (!displayName || !platform) return NextResponse.json({ error: "Choose a computer name and platform." }, { status: 400 });
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("create_computer_enrollment", { target_organization_id: identity.organizationId, target_display_name: displayName, target_platform: platform });
    if (error || !data) return NextResponse.json({ error: error?.message ?? "Enrollment could not be created." }, { status: 403 });
    return NextResponse.json(data, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Enrollment could not be created." }, { status: 502 });
  }
}
