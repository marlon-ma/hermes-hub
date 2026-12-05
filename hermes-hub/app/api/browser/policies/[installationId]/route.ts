import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOMAIN = /^[a-z0-9*][a-z0-9.*-]{0,251}[a-z0-9]$/i;

function normalizeDomains(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 40) return null;
  const domains: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    const domain = entry.trim().toLowerCase().replace(/^https?:\/\//, "").split("/", 1)[0];
    // '*' is the full-trust marker: the Agent may browse any domain.
    if (!domain || (domain !== "*" && !DOMAIN.test(domain))) return null;
    domains.push(domain);
  }
  return [...new Set(domains)];
}

export async function PATCH(request: Request, { params }: { params: Promise<{ installationId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { installationId } = await params;
    if (!UUID.test(installationId)) {
      return NextResponse.json({ error: "Invalid Agent installation." }, { status: 400 });
    }
    const body = await request.json() as Record<string, unknown>;
    if (typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be true or false." }, { status: 400 });
    }
    const allowedDomains = normalizeDomains(body.allowedDomains);
    const maximumActionLevel = body.maximumActionLevel;
    if (allowedDomains === null) {
      return NextResponse.json({ error: "allowedDomains must be a list of valid domains." }, { status: 400 });
    }
    if (!Number.isInteger(maximumActionLevel) || Number(maximumActionLevel) < 0 || Number(maximumActionLevel) > 3) {
      return NextResponse.json({ error: "maximumActionLevel must be 0, 1, 2 or 3." }, { status: 400 });
    }

    const supabase = await createClient();
    const { error } = await supabase
      .from("agent_browser_policies")
      .update({
        enabled: body.enabled,
        allowed_domains: allowedDomains,
        maximum_action_level: Number(maximumActionLevel),
        updated_at: new Date().toISOString(),
      })
      .eq("installation_id", installationId);
    if (error) return NextResponse.json({ error: error.message }, { status: 403 });
    return NextResponse.json({ ok: true, enabled: body.enabled, allowedDomains, maximumActionLevel });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "Browser policy could not be updated." }, { status: 502 });
  }
}
