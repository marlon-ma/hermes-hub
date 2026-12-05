"use client";

import { Gauge } from "lucide-react";
import { useEffect, useState } from "react";
import type { ModelUsageSummary } from "@/app/api/usage/model/route";

// Month-to-date model spend, one quiet line. Mounted on the /connections
// company-model card and reusable anywhere: scope="user" is the member's own
// Saad, scope="company" the org totals. Self-fetching from
// /api/usage/model?scope=… — no other props required.

function money(value: number | null, approximate: boolean): string {
  if (value === null) return "—";
  return `${approximate ? "~" : ""}$${value.toFixed(2)}`;
}

export function ModelUsageStrip({ scope }: { scope: "user" | "company" }) {
  const [summary, setSummary] = useState<ModelUsageSummary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`/api/usage/model?scope=${scope}`, { cache: "no-store" });
        if (!response.ok) throw new Error(String(response.status));
        const payload = (await response.json()) as ModelUsageSummary;
        if (!cancelled) setSummary(payload);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scope]);

  // A spend meter that cannot load should disappear, not alarm — the card it
  // rides on has its own health surfaces.
  if (failed) return null;

  const costTitle =
    summary && summary.estCostUsd === null && summary.requests > 0
      ? `No public price for ${summary.topModel ?? "the models used"}.`
      : undefined;

  return (
    <div
      className="small faint"
      style={{ alignItems: "center", display: "flex", gap: "6px", minHeight: "20px" }}
    >
      <Gauge aria-hidden="true" size={13} />
      {summary === null ? (
        <span>Checking this month&#8217;s usage…</span>
      ) : summary.requests === 0 ? (
        <span>No usage yet — Saad hasn&#8217;t made any model calls this billing period.</span>
      ) : scope === "company" ? (
        <span title={costTitle}>
          This month: {summary.requests.toLocaleString()} requests
          {" · "}{money(summary.estCostUsd, summary.approximate)}
          {summary.topModel ? <> · top model {summary.topModel}</> : null}
        </span>
      ) : (
        <span title={costTitle}>
          Your Saad used {money(summary.estCostUsd, summary.approximate)} this month
          {" · "}{summary.requests.toLocaleString()} requests
        </span>
      )}
    </div>
  );
}
