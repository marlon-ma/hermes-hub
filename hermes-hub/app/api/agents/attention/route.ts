import { NextResponse } from "next/server";
import { getAgentAttention } from "@/lib/hermes/agent-attention";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";

/**
 * Count of the caller's agents that currently need them — feeds the nav badge.
 * Same computation as the /agents grid chips; getAgentAttention never throws.
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const attention = await getAgentAttention(identity);
    return NextResponse.json({ count: attention.count });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    // The badge treats any failure as "no badge" — never a broken nav.
    return NextResponse.json({ count: 0 });
  }
}
