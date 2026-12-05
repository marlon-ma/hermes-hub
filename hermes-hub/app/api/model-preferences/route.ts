import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function PATCH(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const body = (await request.json()) as Record<string, unknown>;
    const workspaceMode = body.workspaceMode === "personal" ? "personal" : body.workspaceMode === "company" ? "company" : null;
    const modelSource = body.modelSource === "personal" ? "personal" : body.modelSource === "company" ? "company" : null;
    const personalConnectionId = typeof body.personalConnectionId === "string" ? body.personalConnectionId : null;
    if (!workspaceMode || !modelSource) {
      return NextResponse.json({ error: "Invalid workspace model preference." }, { status: 400 });
    }
    if (modelSource === "personal" && (!personalConnectionId || !UUID.test(personalConnectionId))) {
      return NextResponse.json({ error: "Choose a connected personal model." }, { status: 400 });
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("workspace_model_preferences")
      .update({
        model_source: modelSource,
        personal_model_connection_id: modelSource === "personal" ? personalConnectionId : null,
        updated_at: new Date().toISOString(),
      })
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("workspace_mode", workspaceMode)
      .select("workspace_mode,model_source,personal_model_connection_id")
      .single();

    if (error || !data) {
      return NextResponse.json({ error: "Stack policy does not allow this model source." }, { status: 403 });
    }
    return NextResponse.json({ preference: data });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Model preference could not be updated." }, { status: 502 });
  }
}
