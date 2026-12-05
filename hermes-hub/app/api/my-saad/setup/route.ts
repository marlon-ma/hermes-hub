import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { normalizePersonalTools } from "@/lib/hermes/personal-tools";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const body = (await request.json()) as {
      name?: unknown;
      purpose?: unknown;
      startMode?: unknown;
      tools?: unknown;
    };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const purpose = typeof body.purpose === "string" ? body.purpose.trim() : "";
    const startMode = body.startMode === "fresh" ? "fresh" : body.startMode === "hawala" ? "hawala" : null;
    const tools = normalizePersonalTools(body.tools);

    if (!name || name.length > 40 || purpose.length > 500 || !startMode || !tools) {
      return NextResponse.json({ error: "Choose a valid name and starting point." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("setup_personal_agent", {
      target_name: name,
      target_organization_id: identity.organizationId,
      target_purpose: purpose,
      target_start_mode: startMode,
      target_tools: tools,
    });
    if (error || !data) {
      return NextResponse.json({ error: error?.message || "My Saad could not be prepared." }, { status: 502 });
    }
    return NextResponse.json({ runtimeId: data, status: "provisioning" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "My Saad could not be prepared." }, { status: 502 });
  }
}
