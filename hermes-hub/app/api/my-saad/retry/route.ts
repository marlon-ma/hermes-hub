import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";

// Reaching attempt 10 used to be terminal: the transition trigger refuses to
// lower attempt_count, so recovery meant service-role SQL on the droplet. The
// RPC is argument-less and resolves the caller's own row, so this route only has
// to forward the call.
export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    // Aligns with the provisioning cooldown: hammering retry cannot help.
    if (!rateLimit(`retry:${identity.userId}`, { limit: 1, windowSeconds: 300 })) {
      return NextResponse.json({ error: "Retry was just attempted — give it a few minutes." }, { status: 429 });
    }
    const supabase = await createClient();
    const { error } = await supabase.rpc("retry_personal_provisioning");
    if (error) {
      return NextResponse.json(
        { error: error.message || "My Saad could not be retried." },
        { status: 409 },
      );
    }
    return NextResponse.json({ status: "provisioning" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "My Saad could not be retried." }, { status: 502 });
  }
}
