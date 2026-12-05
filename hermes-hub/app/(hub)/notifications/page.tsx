import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import { Settings2 } from "lucide-react";
import Link from "next/link";
import { connection } from "next/server";
import { NotificationsList } from "@/components/notifications-list";
import { SegmentedTabs, Toolbar } from "@/components/ui";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import type { NotificationFeedRow } from "@/lib/hermes/notification-feed";
import type { NotificationKind } from "@/lib/hermes/notification-kinds";
import { isNotificationKind, NOTIFICATION_KIND_COPY, NOTIFICATION_KINDS } from "@/lib/hermes/notification-kinds";
import { previewMode } from "@/lib/hermes/preview";
import { previewNotifications } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

const PAGE_SIZE = 30;

type NotificationsPageData = {
  rows: NotificationFeedRow[];
  hasMore: boolean;
  unread: number;
};

/**
 * First page of the rail, straight from personal_notifications — the same
 * table GET /api/notifications reads. The client island pages further through
 * that route, so the two must stay shape-identical.
 */
async function loadNotifications(
  identity: DashboardIdentity,
  kind: NotificationKind | null,
  unreadOnly: boolean,
): Promise<NotificationsPageData> {
  const supabase = await createClient();
  let listQuery = supabase
    .from("personal_notifications")
    .select("id,event_kind,title,body,hub_link,status,error_code,read_at,created_at")
    .eq("organization_id", identity.organizationId)
    .eq("user_id", identity.userId);
  if (kind) listQuery = listQuery.eq("event_kind", kind);
  if (unreadOnly) listQuery = listQuery.is("read_at", null);
  const [list, unread] = await Promise.all([
    // One row past PAGE_SIZE answers hasMore without a count query.
    listQuery.order("created_at", { ascending: false }).range(0, PAGE_SIZE),
    supabase
      .from("personal_notifications")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .is("read_at", null),
  ]);
  if (list.error || unread.error) throw new Error("Notifications could not be loaded. Please try again.");
  const rows = list.data ?? [];
  return {
    rows: rows.slice(0, PAGE_SIZE),
    hasMore: rows.length > PAGE_SIZE,
    unread: unread.count ?? 0,
  };
}

function previewData(kind: NotificationKind | null, unreadOnly: boolean): NotificationsPageData {
  const rows = previewNotifications().filter((row) => (!kind || row.event_kind === kind) && (!unreadOnly || !row.read_at));
  return {
    rows,
    hasMore: false,
    unread: previewNotifications().filter((row) => !row.read_at).length,
  };
}

export default async function NotificationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const [identity, params] = await Promise.all([requireDashboardIdentity(), searchParams]);
  const requested = typeof params.kind === "string" ? params.kind : null;
  const kind = isNotificationKind(requested) ? requested : null;
  const unreadOnly = params.read === "unread";
  const link = (nextKind: string | null, onlyUnread: boolean) => { const query = new URLSearchParams(); if (nextKind) query.set("kind", nextKind); if (onlyUnread) query.set("read", "unread"); return `/notifications${query.size ? `?${query}` : ""}`; };
  const { rows, hasMore, unread } = previewMode
    ? previewData(kind, unreadOnly)
    : await loadNotifications(identity, kind, unreadOnly);

  return (
    <div className={`page ${styles.page}`}>
      <WorkspacePageHeader
        eyebrow="Updates"
        title="Notifications"
        description="Finished work, requests for your input, and updates from your agents."
        actions={<Link className="secondary-button" href="/settings?section=notifications"><Settings2 size={15} /> Notification settings</Link>}
      />

      {/* One filter row: read state on the left, kind chips beside it (they
          wrap under it on narrow screens) — not two strips stacked with a page gap. */}
      <Toolbar className="notification-toolbar">
        <SegmentedTabs
          items={[{ id: "all", label: "All updates", href: link(kind, false) }, { id: "unread", label: "Unread", href: link(kind, true) }]}
          label="Notification read status"
          value={unreadOnly ? "unread" : "all"}
        />
        <nav className="workspace-filters" aria-label="Filter notifications">
          <Link aria-current={kind === null ? "page" : undefined} href={link(null,unreadOnly)}>
            All
          </Link>
          {NOTIFICATION_KINDS.map((value) => (
            <Link
              aria-current={value === kind ? "page" : undefined}
              href={link(value,unreadOnly)}
              key={value}
            >
              {NOTIFICATION_KIND_COPY[value]}
            </Link>
          ))}
        </nav>
      </Toolbar>

      <NotificationsList
        initialHasMore={hasMore}
        initialRows={rows}
        initialUnread={unread}
        // Remount on filter change so island state never straddles two kinds.
        key={`${kind ?? "all"}:${unreadOnly}`}
        unreadOnly={unreadOnly}
        kind={kind}
        pageSize={PAGE_SIZE}
      />
    </div>
  );
}
