import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
import { createClient } from "@/lib/supabase/server";

// "Notify me" on the shelved Computers page: a flag in the caller's own auth
// metadata, nothing more. When Companion ships, the launch list is
// `user_metadata.companion_notify = true`.
export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (previewMode) return NextResponse.json({ ok: true, preview: true });
    if (!rateLimit(`companion-interest:${identity.userId}`, { limit: 5, windowSeconds: 3600 })) {
      return NextResponse.json({ error: "Too many attempts — try again later." }, { status: 429 });
    }
    const supabase = await createClient();
    const { error } = await supabase.auth.updateUser({
      data: { companion_notify: true, companion_notify_at: new Date().toISOString() },
    });
    if (error) {
      return NextResponse.json({ error: "Your interest could not be recorded." }, { status: 502 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Your interest could not be recorded." }, { status: 502 });
  }
}
