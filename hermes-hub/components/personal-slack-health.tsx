"use client";

import { useEffect, useState } from "react";
import { Note, StatusDot } from "@/components/ui";

/** Mirror of PersonalSlackHealth in lib/hermes/personal-slack.ts (server-only). */
type Health = {
  totalDeliveries: number;
  sentLast24h: number;
  failedLast24h: number;
  delayedPending: number;
  lastError: { code: string; at: string } | null;
  medianLatencySeconds: number | null;
};

const ERROR_COPY: Record<string, string> = {
  channel_not_found: "DM channel missing — try messaging My Saad once",
  ratelimited: "Slack rate limit",
  slack_delivery_failed: "temporary Slack error",
  slack_not_configured: "Slack app not configured on the worker",
};

/**
 * One-line relay health under the connected-account rows: the surface where
 * "Saad answered — Slack didn't get it" and "the worker is down" finally
 * become visible. Self-fetching so any card can mount it bare; renders
 * nothing while loading and a quiet line on failure — never an error card.
 */
export function PersonalSlackHealth() {
  const [health, setHealth] = useState<Health | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/slack/personal/health", { headers: { Accept: "application/json" } });
        if (!response.ok) throw new Error("unavailable");
        const body = (await response.json()) as Health;
        if (!cancelled) setHealth(body);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (failed) {
    return <p className="small faint connector-health-line">Delivery history is unavailable right now.</p>;
  }
  if (!health) return null;

  if (health.totalDeliveries === 0) {
    return (
      <p className="small faint connector-health-line">
        No Slack traffic yet — DM “My Saad” in Slack to start a thread.
      </p>
    );
  }
  if (health.delayedPending > 0) {
    return (
      <Note className="connector-health-line" data-status="amber" icon={<StatusDot tone="attention" />} tone="attention">
        A reply is taking unusually long — the worker may be catching up.
      </Note>
    );
  }
  if (health.failedLast24h > 0) {
    const reason = health.lastError ? ERROR_COPY[health.lastError.code] ?? health.lastError.code : "delivery error";
    return (
      <Note className="connector-health-line" data-status="amber" icon={<StatusDot tone="attention" />} tone="attention">
        {health.failedLast24h} {health.failedLast24h === 1 ? "reply" : "replies"} failed to deliver ({reason}).
        Saad answered — Slack didn’t get it.
      </Note>
    );
  }
  return (
    <p className="small faint connector-health-line" data-status="connected">
      <StatusDot tone="positive" /> Relay healthy — {health.sentLast24h} {health.sentLast24h === 1 ? "reply" : "replies"} delivered today.
    </p>
  );
}
