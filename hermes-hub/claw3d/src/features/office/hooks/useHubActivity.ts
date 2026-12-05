"use client";

import { useCallback, useEffect, useState } from "react";
import type { GatewayClient, GatewayStatus } from "@/lib/gateway/GatewayClient";
import {
  normalizeHubActivity,
  type HubActivityRun,
} from "@/features/office/history/hubActivity";

const POLL_MS = 60_000; // the hub notification rail's cadence — one bridge rhythm

const EMPTY_RUNS: HubActivityRun[] = [];

/**
 * Durable task-run history in the office (OFFICE_UNIFIED=1): polls
 * activity.list on the gateway every 60s while the adapter advertises the
 * "activity" capability, so the audit panel survives page reloads instead of
 * starting empty each session. `enabled` false — no capability — never
 * touches the gateway and serves an empty feed.
 */
export const useHubActivity = ({
  client,
  status,
  enabled,
}: {
  client: GatewayClient;
  status: GatewayStatus;
  enabled: boolean;
}) => {
  const [runs, setRuns] = useState<HubActivityRun[]>(EMPTY_RUNS);
  const active = enabled && status === "connected";

  const refresh = useCallback(async () => {
    if (!active) return;
    try {
      const result = await client.call<unknown>("activity.list", {});
      setRuns(normalizeHubActivity(result));
    } catch {
      // The audit log must never break on a bridge hiccup; keep the last feed.
    }
  }, [active, client]);

  useEffect(() => {
    if (!active) return;
    // One awaited fetch on activation plus interval refreshes — not a
    // synchronous set-state cascade (the notification rail carries the same
    // waiver).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, refresh]);

  // Inactive (disconnected, or no capability) serves the empty feed without a
  // state reset: the stale rows are simply not shown, and the first refresh
  // after reconnecting replaces them wholesale.
  return {
    runs: active ? runs : EMPTY_RUNS,
    refresh,
  };
};
