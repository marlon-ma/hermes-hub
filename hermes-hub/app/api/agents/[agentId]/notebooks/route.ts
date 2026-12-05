import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { readProfileNotebooks } from "@/lib/hermes/profile-notebooks";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NOTEBOOK_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,95}\.md$/;

/** One notebook's markdown, read live from the owner's own container. */
export async function GET(request: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    const identity = await requireDashboardIdentity();
    const { agentId } = await params;
    if (!UUID.test(agentId)) return NextResponse.json({ error: "Unknown Agent." }, { status: 400 });
    const name = new URL(request.url).searchParams.get("name") ?? "";
    if (!NOTEBOOK_NAME.test(name)) {
      return NextResponse.json({ error: "Unknown notebook." }, { status: 400 });
    }

    // Ownership first: the notebook lives in the caller's runtime, but the
    // agent must still be one they installed, or this leaks a profile name.
    const supabase = await createClient();
    const { data: installation, error } = await supabase
      .from("agent_installations")
      .select("profile")
      .eq("agent_definition_id", agentId)
      .eq("organization_id", identity.organizationId)
      .eq("owner_user_id", identity.userId)
      .maybeSingle();
    if (error) return NextResponse.json({ error: "This Agent could not be loaded. Try again." }, { status: 502 });
    const profile = typeof installation?.profile === "string" && installation.profile.trim()
      ? installation.profile.trim()
      : null;
    if (!profile || profile === "default") {
      return NextResponse.json({ error: "This Agent has no notebooks." }, { status: 404 });
    }

    const listed = await readProfileNotebooks(identity, profile, name);
    // A runtime that did not answer is a 502 the reader can retry — not an
    // empty page passed off as the notebook's content.
    if (!listed.ok) return NextResponse.json({ error: listed.reason }, { status: 502 });
    const match = listed.notebooks.find((entry) => entry.name === name);
    if (!match) return NextResponse.json({ error: "This notebook is no longer available." }, { status: 404 });
    return NextResponse.json({ name, content: match.content ?? "" });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "That notebook could not be opened." }, { status: 502 });
  }
}
