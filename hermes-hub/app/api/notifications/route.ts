import { NextResponse, type NextRequest } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { parseNotificationFeedQuery } from "@/lib/hermes/notification-feed";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

/**
 * The notification rail's feed off personal_notifications (20260807141000).
 * RLS scopes rows to the owner; the explicit filters keep the query shape
 * honest. Every event appears — including DMs that were suppressed or failed
 * — so a person who disabled Slack nudges still sees what happened.
 *
 * A plain GET keeps the bell's original contract (first 30 rows, every kind).
 * `limit`/`offset`/`kind` page and filter the list for /notifications; the
 * response gains `hasMore` for that pager. `unread` stays the global count no
 * matter the filter — it feeds the bell badge, not the filtered view.
 */
export async function GET(request: NextRequest) {
  try {
    const identity = await requireDashboardIdentity();
    const parsed = parseNotificationFeedQuery(request.nextUrl.searchParams);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { limit, offset, kind, unreadOnly } = parsed.query;
    const supabase = await createClient();
    let listQuery = supabase
      .from("personal_notifications")
      .select("id,event_kind,title,body,hub_link,status,error_code,read_at,created_at")
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId);
    if (kind) listQuery = listQuery.eq("event_kind", kind);
    if (unreadOnly) listQuery = listQuery.is("read_at", null);
    const [list, unread] = await Promise.all([
      // range() is inclusive: one row past `limit` answers hasMore without a
      // second count query.
      listQuery.order("created_at", { ascending: false }).range(offset, offset + limit),
      supabase
        .from("personal_notifications")
        .select("id", { count: "exact", head: true })
        .eq("organization_id", identity.organizationId)
        .eq("user_id", identity.userId)
        .is("read_at", null),
    ]);
    if (list.error) throw list.error;
    if (unread.error) throw unread.error;
    const rows = list.data ?? [];
    return NextResponse.json(
      {
        notifications: rows.slice(0, limit),
        unread: unread.count ?? 0,
        hasMore: rows.length > limit,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Notifications could not be loaded." }, { status: 502 });
  }
}

/** Mark-all-read. The rail's only owner-writable columns are read_at/updated_at. */
export async function POST(request: NextRequest) {
  try {
    const identity = await requireDashboardIdentity();
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
    if (body?.action !== "mark_all_read") {
      return NextResponse.json({ error: "Unsupported action." }, { status: 400 });
    }
    const supabase = await createClient();
    const timestamp = new Date().toISOString();
    const { error } = await supabase
      .from("personal_notifications")
      .update({ read_at: timestamp, updated_at: timestamp })
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .is("read_at", null);
    if (error) throw error;
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Notifications could not be updated." }, { status: 502 });
  }
}
