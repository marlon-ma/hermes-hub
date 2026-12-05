import { NextResponse } from "next/server";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { parseCompanyBrainConfig } from "@/lib/hermes/company-brain-config-schema";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export async function PATCH(request: Request) {
  try {
    const identityPromise = requireCompanyBrainOperator();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [identity, body] = await Promise.all([identityPromise, bodyPromise]);
    const config = parseCompanyBrainConfig(body.config);
    const summary = typeof body.summary === "string" ? body.summary.trim() : "";
    if (!config || summary.length > 240) {
      return NextResponse.json({ error: "Company Brain configuration is invalid." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("propose_company_brain_config", {
      target_change_summary: summary,
      target_config: config,
      target_organization_id: identity.organizationId,
    });
    if (error || !data) {
      const status = error?.message?.includes("not ready") ? 409 : 502;
      return NextResponse.json({ error: error?.message || "Configuration could not be queued." }, { status });
    }
    return NextResponse.json({ revisionId: data, status: "queued" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Configuration could not be queued." }, { status: 502 });
  }
}
