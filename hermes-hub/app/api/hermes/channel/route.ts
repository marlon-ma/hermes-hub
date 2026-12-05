import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";

/** The same verified identity/namespace used by the web chat, without tokens. */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    return NextResponse.json({ identity, recoveryPrincipal: chatRecoveryPrincipal(identity) }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Your Agent connection could not be verified." }, { status: 502 });
  }
}
