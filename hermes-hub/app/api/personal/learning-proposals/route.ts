import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

// "Saad suggests teaching the company" — the owner's pending agent-drafted
// proposals. These rows are mirrored out of the owner's private container by
// the runtime worker (there is no Hub->container file path); RLS makes them
// owner-only, and nothing here crosses into company-visible tables — that
// only happens when the human submits through the publish dialog.
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_learning_proposals")
      .select("id,title,summary,content,source_conversation_id,proposed_at,mirrored_at")
      .eq("user_id", identity.userId)
      .eq("status", "pending")
      .order("mirrored_at", { ascending: false })
      .limit(3);
    if (error) {
      return NextResponse.json({ error: "Suggestions are unavailable right now." }, { status: 502 });
    }
    return NextResponse.json({
      proposals: (data ?? []).map((row) => ({
        id: row.id,
        title: row.title,
        summary: row.summary,
        content: row.content,
        sourceConversationId: row.source_conversation_id,
        proposedAt: row.proposed_at ?? row.mirrored_at,
      })),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Suggestions are unavailable right now." }, { status: 502 });
  }
}
