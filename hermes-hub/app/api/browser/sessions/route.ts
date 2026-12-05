import { previewMode } from "@/lib/hermes/preview";
import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getBrowserControlData } from "@/lib/hermes/browser-control";
import { createClient } from "@/lib/supabase/server";
import { browserSessionLabelError } from "@/lib/browser-session-label";
import { browserPageOffset, normalizeBrowserDomain } from "@/lib/browser-experience";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const query = new URL(request.url).searchParams;
    const offset = browserPageOffset(query.get("offset"));
    const agentId = query.get("agent") || undefined;
    if (offset === null || (agentId && !UUID.test(agentId) && !(previewMode && /^preview-installation-\d+$/.test(agentId)))) return NextResponse.json({ error: "Invalid browser history request." }, { status: 400 });
    const data = await getBrowserControlData(identity, { offset, agentId, activeOnly: query.get("active") === "true" });
    return NextResponse.json(data, { status: data.available ? 200 : 502, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Browser sessions could not be loaded." }, { status: 502 });
  }
}

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const body = await request.json() as Record<string, unknown>;
    const installationId = typeof body.installationId === "string" ? body.installationId : "";
    const profileId = typeof body.profileId === "string" && body.profileId ? body.profileId : null;
    const domain = typeof body.domain === "string" ? normalizeBrowserDomain(body.domain) : null;
    const action = typeof body.action === "string" ? body.action.trim() : "";
    const actionLevel = Number.isInteger(body.actionLevel) ? Number(body.actionLevel) : -1;
    const provider = body.provider === "agent_browser" ? "agent_browser" : "steel";
    const labelError = browserSessionLabelError(action);
    if (labelError) return NextResponse.json({ error: labelError, field: "label" }, { status: 400 });
    if (!domain) return NextResponse.json({ error: "Enter a website such as airbnb.com, not a wildcard access rule.", field: "domain" }, { status: 400 });
    if (!UUID.test(installationId) || (profileId && !UUID.test(profileId)) || actionLevel < 0 || actionLevel > 3) {
      return NextResponse.json({ error: "Choose an Agent, domain, and valid action level." }, { status: 400 });
    }
    const supabase = await createClient();
    const { data, error } = await supabase.rpc("request_browser_session", {
      target_action: action,
      target_action_level: actionLevel,
      target_browser_profile_id: profileId,
      target_domain: domain,
      target_installation_id: installationId,
      target_organization_id: identity.organizationId,
      target_request_shared_live_view: body.requestSharedLiveView === true,
      target_provider: provider,
    });
    if (error || !data) return NextResponse.json({ error: error?.message ?? "Browser session could not be requested." }, { status: 403 });
    return NextResponse.json({ sessionId: data }, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "Browser session could not be requested." }, { status: 502 });
  }
}
