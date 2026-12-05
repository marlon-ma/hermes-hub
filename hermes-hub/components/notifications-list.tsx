"use client";

import { BellRing, CheckCheck, Clock, MessageSquare, ShieldCheck, TriangleAlert, Users } from "lucide-react";
import { useRef, useState } from "react";
import { SaadMascot } from "@/components/saad-mascot";
import { Panel, PanelBand, Tile, TileList } from "@/components/ui";
import { RelativeTime } from "@/lib/format-time";
import type { NotificationFeedRow } from "@/lib/hermes/notification-feed";
import { notificationHref } from "@/lib/hermes/notification-feed";
import type { NotificationKind } from "@/lib/hermes/notification-kinds";
import { NOTIFICATION_KIND_COPY } from "@/lib/hermes/notification-kinds";
import { markNotificationsRead } from "@/lib/hermes/notification-client";

type FeedResponse = {
  notifications?: NotificationFeedRow[];
  unread?: number;
  hasMore?: boolean;
};

function rowIcon(kind: string) {
  if (kind === "agent_run_failed") return { icon: <TriangleAlert size={16} />, tone: "attention" as const };
  if (kind === "approval_pending") return { icon: <ShieldCheck size={16} />, tone: "accent" as const };
  if (kind === "project_shared") return { icon: <Users size={16} />, tone: "info" as const };
  if (kind === "task_blocked_needs_input") return { icon: <MessageSquare size={16} />, tone: "info" as const };
  return { icon: <Clock size={16} />, tone: undefined };
}

/**
 * The /notifications list island. The server renders the first page; this
 * component pages further through GET /api/notifications (offset + the active
 * kind filter) and owns mark-all-read. Switching the kind chips remounts it
 * via the server, so state never straddles two filters.
 */
export function NotificationsList({
  initialRows,
  initialHasMore,
  initialUnread,
  kind,
  pageSize,
  unreadOnly = false,
}: {
  initialRows: NotificationFeedRow[];
  initialHasMore: boolean;
  initialUnread: number;
  kind: NotificationKind | null;
  pageSize: number;
  unreadOnly?: boolean;
}) {
  const [rows, setRows] = useState(initialRows);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [unread, setUnread] = useState(initialUnread);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  const loadingRef = useRef(false);
  const markingRef = useRef(false);
  const offsetRef = useRef(initialRows.length);

  async function loadMore() {
    if (loadingRef.current || markingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const params = new URLSearchParams({
        limit: String(pageSize),
        offset: String(offsetRef.current),
      });
      if (kind) params.set("kind", kind);
      if (unreadOnly) params.set("read", "unread");
      const response = await fetch(`/api/notifications?${params}`, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) throw new Error(`feed ${response.status}`);
      const payload = (await response.json()) as FeedResponse;
      const next = Array.isArray(payload.notifications) ? payload.notifications : [];
      offsetRef.current += next.length;
      setRows((current) => {
        // Rows can shift down while we page (a new event arrived); dropping
        // ids we already show keeps React keys unique instead of crashing.
        const seen = new Set(current.map((row) => row.id));
        return [...current, ...next.filter((row) => !seen.has(row.id))];
      });
      setHasMore(payload.hasMore === true);
      if (typeof payload.unread === "number") setUnread(payload.unread);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
      loadingRef.current = false;
    }
  }

  async function markAllRead() {
    if (markingRef.current || loadingRef.current) return;
    markingRef.current = true;
    setMarking(true);
    setMarkError(null);
    try {
      const readAt = await markNotificationsRead();
      setRows((current) => current.map((row) => ({ ...row, read_at: row.read_at ?? readAt })));
      setUnread(0);
      if (unreadOnly) { setRows([]); setHasMore(false); offsetRef.current = 0; }
      window.dispatchEvent(new Event("hermes:notifications-read"));
    } catch (cause) { setMarkError(cause instanceof Error ? cause.message : "Notifications could not be marked read."); }
    finally { markingRef.current = false; setMarking(false); }
  }

  return (
    <Panel as="section" className="notification-feed" pad="none">
      <PanelBand
        actions={unread > 0 ? (
          <button className="soft-button" disabled={marking || loading} onClick={() => void markAllRead()} type="button">
            <CheckCheck aria-hidden="true" size={15} /> {marking ? "Saving…" : "Mark all read"}
          </button>
        ) : (
          <BellRing aria-hidden="true" className="faint" size={17} />
        )}
        hint={unread === 0 ? "All caught up" : `${unread} unread`}
        title={unreadOnly ? "Unread updates" : kind ? NOTIFICATION_KIND_COPY[kind] : "Your updates"}
      />
      {markError ? <div className="inline-error" role="alert">{markError}</div> : null}
      {rows.length === 0 ? (
        <div className="ui-empty notification-feed-empty" data-tone="plain">
          <span className="ui-empty-icon notification-feed-empty-icon"><SaadMascot state="resting" size="mini" /></span>
          <strong className="ui-empty-title">{unreadOnly ? "You’re all caught up" : "Nothing here yet"}</strong>
          <p className="ui-empty-description">
            {unreadOnly ? "No unread updates in this view. Your agents will let you know when something changes." : kind
              ? "No notifications of this kind so far."
              : "Finished routines, blocked tasks, and failed runs will land here."}
          </p>
        </div>
      ) : (
        <TileList className="notification-feed-list">
          {rows.map((row, index) => {
            const { icon, tone } = rowIcon(row.event_kind);
            return (
              <Tile
                align="start"
                className="notification-row"
                data-read={row.read_at ? "true" : undefined}
                description={row.body || undefined}
                href={notificationHref(row)}
                index={index}
                key={row.id}
                leading={icon}
                leadingTone={tone}
                meta={
                  <>
                    <span>{NOTIFICATION_KIND_COPY[row.event_kind as NotificationKind] ?? "Notification"}</span>
                    {row.status === "failed" ? <span>DM failed</span> : null}
                    {row.status === "suppressed" && row.error_code === "slack_not_linked" ? <span>Connect Slack for DMs</span> : null}
                  </>
                }
                title={row.title}
                trailing={
                  <>
                    <RelativeTime className="small faint" iso={row.created_at} />
                    {!row.read_at ? <span role="img" aria-label="Unread" className="notification-unread-dot" /> : null}
                  </>
                }
              />
            );
          })}
        </TileList>
      )}
      {hasMore ? (
        <div className="notification-load-more">
          <button className="soft-button" disabled={loading || marking} onClick={() => void loadMore()} type="button">
            {loading ? "Loading…" : "Load older"}
          </button>
          {failed ? <span className="small faint" role="alert">Could not load more. Try again.</span> : null}
        </div>
      ) : null}
    </Panel>
  );
}
