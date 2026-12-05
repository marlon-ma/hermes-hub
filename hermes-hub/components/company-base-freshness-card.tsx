"use client";

import { BookOpenCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { Pill, Tile } from "@/components/ui";

type BaseHealth = {
  refreshedAt: string;
  fileCount: number;
  manifestSha: string | null;
} | null;

const STALE_TOOLTIP =
  "Personal agents may be reading outdated company context. Refresh runs automatically after each Brain release.";

function ageInHours(refreshedAt: string): number {
  return (Date.now() - new Date(refreshedAt).getTime()) / 3_600_000;
}

function relativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const diffMinutes = Math.round(diffMs / 60_000);
  if (diffMinutes < 1) return "just now";
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.round(diffHours / 24)}d ago`;
}

/** Fourth /company-settings summary card: how fresh the shared Company Base
 *  snapshot is. Fresh <48h, aging <7d, stale beyond that or when no snapshot
 *  (or manifest) has ever been recorded. Data comes from the worker via
 *  company_runtime_health — never SSH from Next. */
export function CompanyBaseFreshnessCard() {
  const [health, setHealth] = useState<BaseHealth>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    fetch("/api/company-brain/health", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) })
      .then(async (response) => {
        if (!response.ok) throw new Error("Company Base status could not be loaded.");
        return response.json();
      })
      .then((payload: { health?: BaseHealth } | null) => {
        if (!cancelled) {
          setHealth(payload?.health ?? null);
          setLoaded(true);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) { setLoaded(true); setFailed(true); }
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [attempt]);

  const ageHours = health ? ageInHours(health.refreshedAt) : null;
  const missingManifest = Boolean(health && !health.manifestSha);
  const stale = ageHours === null || ageHours >= 7 * 24 || missingManifest;
  const tone = stale ? "attention" : ageHours !== null && ageHours >= 48 ? "accent" : "positive";
  const label = stale ? "Stale" : ageHours !== null && ageHours >= 48 ? "Aging" : "Healthy";

  return (
    <div className="company-summary-card" title={failed ? "Company Base status could not be loaded." : label === "Healthy" ? undefined : STALE_TOOLTIP}>
    <Tile
      static
      raised
      leading={<BookOpenCheck aria-hidden="true" size={18} />}
      leadingTone="accent"
      title={!loaded
        ? "Checking…"
        : failed ? "Status unavailable" : health
          ? `Snapshot ${relativeTime(health.refreshedAt)}`
          : "No snapshot recorded"}
      description="Company Base"
      trailing={failed
        ? <button aria-label="Retry Company Base status" className="ghost-button" onClick={() => { setFailed(false); setLoaded(false); setAttempt((current) => current + 1); }} type="button">Retry</button>
        : <Pill tone={tone} dot>{loaded ? label : "…"}</Pill>}
    />
    </div>
  );
}
