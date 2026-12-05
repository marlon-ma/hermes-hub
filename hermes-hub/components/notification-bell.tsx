"use client";

import { Bell, CheckCheck, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import type { NotificationFeedRow } from "@/lib/hermes/notification-feed";
import { notificationHref } from "@/lib/hermes/notification-feed";
import type { NotificationKind } from "@/lib/hermes/notification-kinds";
import { NOTIFICATION_KIND_COPY } from "@/lib/hermes/notification-kinds";
import { markNotificationsRead } from "@/lib/hermes/notification-client";

type Feed = { notifications: NotificationFeedRow[]; unread: number };

const POLL_MS = 60_000;

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const minutes = Math.round((Date.now() - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * Topbar bell: unread count, popover of the last 30 rail events, mark-all-
 * read. Suppressed/failed DMs still appear — the bell is the surface that
 * never depends on Slack working.
 */
export function NotificationBell() {
  const [feed, setFeed] = useState<Feed>({ notifications: [], unread: 0 });
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const refreshingRef = useRef(false);
  const feedEpochRef = useRef(0);
  const markingRef = useRef(false);
  const [marking, setMarking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (refreshingRef.current || markingRef.current) return;
    refreshingRef.current = true;
    const epoch = feedEpochRef.current;
    try {
      const response = await fetch("/api/notifications", { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error("Notifications could not be loaded.");
      const payload = (await response.json()) as Partial<Feed>;
      if (epoch !== feedEpochRef.current) return;
      setFeed({
        notifications: Array.isArray(payload.notifications) ? payload.notifications : [],
        unread: typeof payload.unread === "number" ? payload.unread : 0,
      });
      setError(null);
    } catch {
      if (epoch === feedEpochRef.current) setError("Notifications could not be loaded. Try again.");
    } finally { refreshingRef.current = false; setLoading(false); }
  }, []);

  useEffect(() => {
    // One awaited fetch on mount — not a synchronous set-state cascade.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const onRead = () => void refresh();
    window.addEventListener("hermes:notifications-read", onRead);
    return () => window.removeEventListener("hermes:notifications-read", onRead);
  }, [refresh]);

  // Steady 60s — the bell has no busy mode — paused while the tab is hidden
  // and refreshed the moment it becomes visible again.
  useAdaptivePoll(() => void refresh(), { activeMs: POLL_MS, idleMs: POLL_MS, active: false });

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape") { setOpen(false); triggerRef.current?.focus(); }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open]);

  async function markAllRead() {
    if (markingRef.current) return;
    markingRef.current = true;
    feedEpochRef.current += 1;
    setMarking(true);
    setError(null);
    try {
      const readAt = await markNotificationsRead();
      setFeed((current) => ({ notifications: current.notifications.map((row) => ({ ...row, read_at: row.read_at ?? readAt })), unread: 0 }));
      window.dispatchEvent(new Event("hermes:notifications-read"));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Notifications could not be marked read."); }
    finally { markingRef.current = false; setMarking(false); }
  }

  return (
    <div ref={containerRef} className="notification-bell">
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={feed.unread > 0 ? `Notifications, ${feed.unread} unread` : "Notifications"}
        className="icon-button"
        onClick={() => { setOpen((value) => !value); if (!open) void refresh(); }}
        ref={triggerRef}
        title="Notifications"
        type="button"
      >
        <Bell aria-hidden="true" size={17} />
        {feed.unread > 0 ? (
          <span aria-hidden="true" className="notification-badge">
            {feed.unread > 99 ? "99+" : feed.unread}
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="panel notification-popover" role="dialog" aria-label="Notifications">
          <div className="notification-head">
            <span className="panel-title">Notifications</span>
            {feed.unread > 0 ? (
              <button
                className="small notification-mark-read"
                disabled={marking}
                onClick={() => void markAllRead()}
                type="button"
              >
                <CheckCheck aria-hidden="true" size={13} /> {marking ? "Saving…" : "Mark all read"}
              </button>
            ) : null}
          </div>
          {error ? <div className="inline-error" role="alert">{error}<button className="ghost-button" onClick={() => void refresh()} type="button">Retry</button></div> : null}
          {loading ? <p className="small faint notification-empty" role="status"><LoaderCircle aria-hidden="true" className="spin" size={14} /> Loading notifications…</p> : feed.notifications.length === 0 && !error ? (
            <p className="small faint notification-empty">
              Nothing yet. Finished routines, blocked tasks, and failed runs will land here.
            </p>
          ) : (
            <div className="ui-tile-list">
              {feed.notifications.map((row, index) => (
                <a
                  className="ui-tile ui-rise notification-row"
                  data-leading="false"
                  data-read={row.read_at ? "true" : undefined}
                  data-size="sm"
                  data-trailing={row.read_at ? "false" : undefined}
                  href={notificationHref(row)}
                  key={row.id}
                  onClick={() => setOpen(false)}
                  style={{ "--i": index } as CSSProperties}
                >
                  <span className="ui-tile-body">
                    <span className="ui-tile-title">{row.title}</span>
                    <span className="ui-tile-meta">
                      <span>{NOTIFICATION_KIND_COPY[row.event_kind as NotificationKind] ?? "Notification"}</span>
                      <span>{relativeTime(row.created_at)}</span>
                      {row.status === "failed" ? <span>DM failed</span> : null}
                      {row.status === "suppressed" && row.error_code === "slack_not_linked"
                        ? <span>Connect Slack for DMs</span>
                        : null}
                    </span>
                  </span>
                  {!row.read_at ? (
                    <span className="ui-tile-trailing"><span aria-hidden="true" className="notification-unread-dot" /></span>
                  ) : null}
                </a>
              ))}
            </div>
          )}
          <a
            className="small notification-view-all"
            href="/notifications"
            onClick={() => setOpen(false)}
          >
            View all
          </a>
        </div>
      ) : null}
    </div>
  );
}
