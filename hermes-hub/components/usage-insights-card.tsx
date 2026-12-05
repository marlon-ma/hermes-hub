"use client";

import { Activity, ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { UsageInsights } from "@/app/api/usage/insights/route";
import { Note, Panel, SectionHeader, Stack, StatTiles } from "@/components/ui";
import styles from "./manage-workspace.module.css";

// 30-day usage insights card: turns sparkline, stat tiles, top-tools bars and
// a model-split stacked bar. Self-fetching from /api/usage/insights?scope=…
// (default "user" — the caller's own Saad; "company" is the admin org view of
// the shared runtime). Data is the worker's daily in-container rollup —
// aggregates only, so this card can never show content.
//
// Chart colors are a 3-slot categorical palette drawn near the app's accent /
// info / positive tokens and validated with the dataviz palette checker for
// both themes (CVD ΔE, lightness band, contrast — light on #ffffff, dark on
// #30302e). Series identity never relies on color alone: every mark carries a
// text label or legend row.
const VIZ_STYLE = `
.usage-viz { --viz-1: #c6613f; --viz-2: #2d6ae3; --viz-3: #2e7d43; }
[data-theme="dark"] .usage-viz { --viz-1: #cf6a48; --viz-2: #4a86f0; --viz-3: #31a35a; }
`;

const SEGMENT_VARS = ["var(--viz-1)", "var(--viz-2)", "var(--viz-3)"] as const;

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  if (value >= 1_000) return `${(value / 1000).toFixed(1)}K`;
  return value.toLocaleString();
}

function lastThirtyDays(insights: UsageInsights): { day: string; turns: number }[] {
  const byDay = new Map(insights.days.map((entry) => [entry.day, entry.turns]));
  const series: { day: string; turns: number }[] = [];
  for (let back = 29; back >= 0; back -= 1) {
    const day = new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    series.push({ day, turns: byDay.get(day) ?? 0 });
  }
  return series;
}

function Sparkline({ series }: { series: { day: string; turns: number }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const width = 560;
  const height = 64;
  const pad = 6;
  const max = Math.max(1, ...series.map((point) => point.turns));
  const x = (index: number) => pad + (index * (width - 2 * pad)) / (series.length - 1);
  const y = (turns: number) => height - pad - (turns / max) * (height - 2 * pad);
  const path = series
    .map((point, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(point.turns).toFixed(1)}`)
    .join(" ");
  const area = `${path} L${x(series.length - 1).toFixed(1)},${height - pad} L${x(0).toFixed(1)},${height - pad} Z`;
  const last = series[series.length - 1];
  const hovered = hover !== null ? series[hover] : null;

  return (
    <div style={{ position: "relative" }}>
      <svg
        aria-label="Turns per day, last 30 days"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(event) => {
          const bounds = svgRef.current?.getBoundingClientRect();
          if (!bounds) return;
          const ratio = (event.clientX - bounds.left) / bounds.width;
          const index = Math.round(ratio * (series.length - 1));
          setHover(Math.max(0, Math.min(series.length - 1, index)));
        }}
        preserveAspectRatio="none"
        ref={svgRef}
        role="img"
        style={{ display: "block", height: "64px", width: "100%" }}
        viewBox={`0 0 ${width} ${height}`}
      >
        {/* Baseline: hairline, recessive. */}
        <line stroke="var(--line)" strokeWidth={1} x1={pad} x2={width - pad} y1={height - pad} y2={height - pad} />
        <path d={area} fill="var(--viz-1)" opacity={0.1} />
        <path d={path} fill="none" stroke="var(--viz-1)" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} />
        {hover !== null ? (
          <line stroke="var(--line-strong)" strokeWidth={1} x1={x(hover)} x2={x(hover)} y1={pad} y2={height - pad} />
        ) : null}
        {/* End dot (or hovered dot) with a 2px surface ring. */}
        <circle
          cx={x(hover ?? series.length - 1)}
          cy={y((hovered ?? last).turns)}
          fill="var(--viz-1)"
          r={4}
          stroke="var(--surface)"
          strokeWidth={2}
        />
      </svg>
      {hovered ? (
        <div
          className={styles.chartTip}
          style={{
            left: `${((hover ?? 0) / (series.length - 1)) * 100}%`,
            transform: `translate(${(hover ?? 0) > series.length / 2 ? "-100%" : "0"}, -100%)`,
          }}
        >
          {new Date(`${hovered.day}T00:00:00Z`).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            timeZone: "UTC",
          })}
          {" · "}
          <strong>{hovered.turns.toLocaleString()}</strong> turns
        </div>
      ) : null}
    </div>
  );
}

function ToolBars({ tools }: { tools: UsageInsights["topTools"] }) {
  const max = Math.max(1, ...tools.map((tool) => tool.count));
  return (
    <div style={{ display: "grid", gap: "8px" }}>
      {tools.slice(0, 6).map((tool) => (
        <div
          key={tool.name}
          className={styles.barRow}
          title={`${tool.name}: ${tool.count.toLocaleString()} calls`}
        >
          <span>{tool.name}</span>
          <span aria-hidden="true" className={styles.barTrack}>
            <span className={styles.barFill} style={{ background: "var(--viz-1)", width: `${Math.max(2, (tool.count / max) * 100)}%` }} />
          </span>
          <span className={styles.barValue}>{compact(tool.count)}</span>
        </div>
      ))}
    </div>
  );
}

function ModelSplit({ models }: { models: UsageInsights["modelBreakdown"] }) {
  // Fixed categorical order, three seats; the tail folds into a gray "Other"
  // rather than minting hues (dataviz series ladder).
  const seats = models.slice(0, 3);
  const rest = models.slice(3);
  const otherShare = rest.reduce((sum, model) => sum + model.share, 0);
  const segments = [
    ...seats.map((model, index) => ({
      color: SEGMENT_VARS[index],
      label: model.model,
      share: model.share,
    })),
    ...(otherShare > 0.001 ? [{ color: "var(--ink-faint)", label: "Other", share: otherShare }] : []),
  ].filter((segment) => segment.share > 0.001);
  if (segments.length === 0) return null;
  return (
    <div style={{ display: "grid", gap: "8px" }}>
      <div aria-hidden="true" style={{ display: "flex", gap: "2px", height: "10px" }}>
        {segments.map((segment) => (
          <span
            key={segment.label}
            style={{
              background: segment.color,
              borderRadius: "4px",
              display: "block",
              width: `${(segment.share * 100).toFixed(1)}%`,
            }}
            title={`${segment.label} · ${(segment.share * 100).toFixed(0)}%`}
          />
        ))}
      </div>
      <div className={styles.legend}>
        {segments.map((segment) => (
          <span key={segment.label}>
            <span aria-hidden="true" className={styles.swatch} style={{ background: segment.color }} />
            {segment.label} {(segment.share * 100).toFixed(0)}%
          </span>
        ))}
      </div>
    </div>
  );
}

export function UsageInsightsCard({
  scope = "user",
  collapsible = false,
  showCost = true,
}: {
  scope?: "user" | "company";
  collapsible?: boolean;
  // S8 (20260807 integration review): on /company-settings this card sits
  // right under OrgUsageRollup, which is the org's authoritative spend
  // figure (the model gateway's ledger, month-to-date). This card's own
  // cost estimate is a *different* number over a *different* window (this
  // container's local activity log, trailing 30 days) — showing both costs
  // side by side with no labels reads as two contradictory answers to "what
  // did we spend?". Set showCost={false} to reframe the card as pure
  // activity (turns/tools/model split, no dollar figure) instead of
  // deleting either data path.
  showCost?: boolean;
}) {
  const [insights, setInsights] = useState<UsageInsights | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(!collapsible);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      try {
        const response = await fetch(`/api/usage/insights?scope=${scope}`, { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
        if (!response.ok) throw new Error(String(response.status));
        const payload = (await response.json()) as UsageInsights;
        if (!cancelled) { setInsights(payload); setFailed(false); }
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [scope, attempt]);

  const series = useMemo(() => (insights ? lastThirtyDays(insights) : []), [insights]);

  if (failed) return <Panel>
    <Stack>
      <SectionHeader title={showCost ? "Usage" : "Activity"} hint="Last 30 days" actions={<Activity className="faint" size={17} aria-hidden="true" />} style={{ margin: 0 }} />
      <Note tone="attention" role="alert" action={<button className="ui-note-action" onClick={() => { setFailed(false); setAttempt((current) => current + 1); }} type="button">Retry</button>}>
        Usage insights could not be loaded.
      </Note>
    </Stack>
  </Panel>;

  const totals = insights?.totals;
  const unpricedModel = insights?.modelBreakdown.find(
    (model) => model.costStatus === "unknown",
  )?.model;
  const costValue =
    totals == null || insights == null
      ? "…"
      : totals.costStatus === "included"
        ? "Included"
        : totals.estCostUsd === null
          ? "—"
          : `$${totals.estCostUsd.toFixed(2)}`;
  const costTitle =
    totals?.costStatus === "included"
      ? "Billed through the company subscription — no per-token charge."
      : totals?.estCostUsd === null
        ? `No public price for ${unpricedModel ?? "the models used"}.`
        : undefined;

  const summaryLine =
    insights === null
      ? "Loading…"
      : insights.empty
        ? "Usage appears after your first day with Saad."
        : showCost
          ? `${compact(totals?.turns ?? 0)} turns · ${compact((totals?.tokensIn ?? 0) + (totals?.tokensOut ?? 0))} tokens · ${costValue} (30 days)`
          : `${compact(totals?.turns ?? 0)} turns · ${compact((totals?.tokensIn ?? 0) + (totals?.tokensOut ?? 0))} tokens (30 days)`;

  const title = showCost ? "Usage" : "Activity";
  // The one-line source/window label the S8 fix asks for: this card reads
  // the container's own daily rollup, never the gateway ledger — spelling
  // that out here is what keeps it from reading as a second, contradictory
  // spend figure next to OrgUsageRollup on /company-settings.
  const sourceNote = showCost
    ? "This runtime's activity log · trailing 30 days."
    : "This runtime's activity log · trailing 30 days · not a spend figure — see Model usage above for cost.";

  return (
    <Panel aria-label={title} className="usage-viz">
      <style>{VIZ_STYLE}</style>
      <Stack gap="lg">
      <div style={{ alignItems: "center", display: "flex", gap: "10px" }}>
        {collapsible ? (
          <button
            aria-expanded={open}
            className="ghost-button"
            onClick={() => setOpen((current) => !current)}
            style={{ padding: "4px" }}
            type="button"
          >
            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </button>
        ) : null}
        <SectionHeader title={title} hint={open ? "Last 30 days" : summaryLine} actions={<Activity className="faint" size={17} aria-hidden="true" />} style={{ margin: 0, flex: 1 }} />
      </div>

      {!open ? null : insights === null ? (
        <p className="small faint" style={{ margin: 0 }}>Loading usage…</p>
      ) : insights.empty ? (
        <p className="small faint" style={{ margin: 0 }}>Usage appears after your first day with Saad.</p>
      ) : (
        <div style={{ display: "grid", gap: "18px" }}>
          <StatTiles items={[
            { label: "Turns", value: compact(totals?.turns ?? 0) },
            { label: "Tokens", value: compact((totals?.tokensIn ?? 0) + (totals?.tokensOut ?? 0)), hint: `${compact(totals?.tokensIn ?? 0)} in · ${compact(totals?.tokensOut ?? 0)} out` },
            ...(showCost ? [{ label: "Est. cost", value: costValue, hint: costTitle }] : []),
          ]} />

          <Sparkline series={series} />

          {insights.topTools.length > 0 ? (
            <div style={{ display: "grid", gap: "10px" }}>
              <span className="small faint">Top tools</span>
              <ToolBars tools={insights.topTools} />
            </div>
          ) : null}

          {insights.modelBreakdown.length > 1 ? (
            <div style={{ display: "grid", gap: "10px" }}>
              <span className="small faint">Model split</span>
              <ModelSplit models={insights.modelBreakdown} />
            </div>
          ) : null}

          <p className="small faint" style={{ margin: 0 }}>
            {showCost ? "Estimated from the model catalog; your Codex subscription may differ." : sourceNote}
          </p>
        </div>
      )}
      </Stack>
    </Panel>
  );
}
