"use client";

import { useCallback, useEffect, useState } from "react";
import type { GatewayClient, GatewayStatus } from "@/lib/gateway/GatewayClient";
import {
  markFeedAllRead,
  normalizeHubNotificationsFeed,
  type HubNotificationsFeed,
} from "@/features/office/notifications/hubNotifications";

const POLL_MS = 60_000; // the hub bell's cadence — the two surfaces stay in step

const EMPTY_FEED: HubNotificationsFeed = { notifications: [], unread: 0 };

/**
 * The hub notification rail in the office (OFFICE_UNIFIED=1): polls
 * notifications.list on the gateway every 60s while the adapter advertises
 * the "notifications" capability, refreshes immediately on the adapter's
 * "notifications" changed nudge, and mirrors the hub bell's mark-all-read
 * semantics (optimistic clear, the next refresh reconciles). `enabled`
 * false — no capability — never touches the gateway and serves an empty feed.
 */
export const useHubNotifications = ({
  client,
  status,
  enabled,
}: {
  client: GatewayClient;
  status: GatewayStatus;
  enabled: boolean;
}) => {
  const [feed, setFeed] = useState<HubNotificationsFeed>(EMPTY_FEED);
  const active = enabled && status === "connected";

  const refresh = useCallback(async () => {
    if (!active) return;
    try {
      const result = await client.call<unknown>("notifications.list", {});
      setFeed(normalizeHubNotificationsFeed(result));
    } catch {
      // The inbox must never break on a bridge hiccup; keep the last feed.
    }
  }, [active, client]);

  useEffect(() => {
    if (!active) return;
    // One awaited fetch on activation plus interval refreshes — not a
    // synchronous set-state cascade (the hub bell carries the same waiver).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, refresh]);

  useEffect(() => {
    if (!active) return;
    // Adapter nudge (OFFICE_UNIFIED=1): notifications.markAllRead on any of
    // this tenant's sockets broadcasts {event:"notifications",
    // payload:{kind:"changed"}} — re-list right away so every open office
    // agrees on the unread count; the 60s poll above stays as the safety net.
    return client.onEvent((event) => {
      if (event.event !== "notifications") return;
      const payload = event.payload;
      const kind =
        payload && typeof payload === "object"
          ? (payload as { kind?: unknown }).kind
          : null;
      if (kind === "changed") void refresh();
    });
  }, [active, client, refresh]);

  const markAllRead = useCallback(() => {
    if (!active) return;
    setFeed((current) => markFeedAllRead(current, new Date().toISOString()));
    client.call("notifications.markAllRead", {}).catch(() => {
      // Optimistic UI already cleared; the next refresh reconciles.
    });
  }, [active, client]);

  // Inactive (disconnected, or no capability) serves the empty feed without a
  // state reset: the stale rows are simply not shown, and the first refresh
  // after reconnecting replaces them wholesale.
  return {
    notifications: active ? feed.notifications : EMPTY_FEED.notifications,
    unread: active ? feed.unread : 0,
    refresh,
    markAllRead,
  };
};
