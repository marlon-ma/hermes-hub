import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

/**
 * Tasks the agent thinks are worth doing, waiting for the person to decide.
 *
 * Suggestions never execute on their own — accepting one is a separate,
 * user-authored enqueue (see ./[suggestionId]/route.ts), so the employee stays
 * the requester of every card that reaches the board.
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_task_suggestions")
      .select("id,runtime_id,title,body,assignee,source_conversation_id,reason,status,created_at")
      .eq("user_id", identity.userId)
      .eq("status", "suggested")
      .order("created_at", { ascending: false })
      .limit(25);
    if (error) {
      return NextResponse.json({ error: "Suggestions are not available right now." }, { status: 502 });
    }
    return NextResponse.json({
      suggestions: (data ?? []).map((row) => ({
        id: row.id,
        runtimeId: row.runtime_id,
        title: row.title,
        body: row.body,
        assignee: row.assignee,
        sourceConversationId: row.source_conversation_id,
        reason: row.reason,
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Suggestions are not available right now." }, { status: 502 });
  }
}
