"use client";

import type { ReactNode } from "react";

import type {
  CostDailyRow,
  UsageAgentAggregate,
  UsageTotals,
} from "@/features/office/hooks/useUsageAnalytics";
import { formatCurrency } from "@/lib/office/usageAnalyticsPresentation";

export type UsageModelAggregate = {
  provider: string | null;
  model: string | null;
  totals: UsageTotals;
};

export type UsageStatCardData = {
  label: string;
  value: string;
  hint?: string;
};

// Skin slots consumed the same way ImmersiveShell takes className props: each
// consumer keeps its own palette (amber hub panel vs teal ATM ledger) while the
// markup lives here once.
export type UsageAnalyticsPalette = {
  root: string;
  section: string;
  sectionHeader: string;
  sectionTitle: string;
  sectionSubtitle: string;
  sectionBody: string;
  statGrid: string;
  statCard: string;
  statCardLabel: string;
  statCardValue: string;
  statCardHint: string;
  barsRow: string;
  barColumn: string;
  barValue: string;
  barTrack: string;
  barFill: string;
  barDate: string;
  barMinHeightPct: number;
  list: string;
  listRow: string;
  listRowInteractive?: string;
  listRowTitle: string;
  listRowSecondary: string;
  listRowPrimary: string;
  emptyState: string;
  emptyStateSuccess?: string;
  emptyStateDanger?: string;
  breakdownGroup: string;
};

type UsageSectionCopy = {
  title: string;
  subtitle?: string;
};

export function UsageSection({
  palette,
  title,
  subtitle,
  action,
  children,
}: UsageSectionCopy & {
  palette: UsageAnalyticsPalette;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={palette.section}>
      <div className={palette.sectionHeader}>
        <div>
          <div className={palette.sectionTitle}>{title}</div>
          {subtitle ? <div className={palette.sectionSubtitle}>{subtitle}</div> : null}
        </div>
        {action}
      </div>
      <div className={palette.sectionBody}>{children}</div>
    </section>
  );
}

export function UsageStatCard({
  palette,
  label,
  value,
  hint,
}: UsageStatCardData & { palette: UsageAnalyticsPalette }) {
  return (
    <div className={palette.statCard}>
      <div className={palette.statCardLabel}>{label}</div>
      <div className={palette.statCardValue}>{value}</div>
      {hint ? <div className={palette.statCardHint}>{hint}</div> : null}
    </div>
  );
}

export function UsageListRow({
  palette,
  title,
  primary,
  secondary,
  onClick,
}: {
  palette: UsageAnalyticsPalette;
  title: string;
  primary: string;
  secondary?: string | null;
  onClick?: () => void;
}) {
  const content = (
    <>
      <div className="min-w-0">
        <div className={palette.listRowTitle}>{title}</div>
        {secondary ? <div className={palette.listRowSecondary}>{secondary}</div> : null}
      </div>
      <div className={palette.listRowPrimary}>{primary}</div>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={palette.listRowInteractive ?? palette.listRow}
      >
        {content}
      </button>
    );
  }
  return <div className={palette.listRow}>{content}</div>;
}

export function UsageEmptyState({
  palette,
  message,
  tone = "neutral",
}: {
  palette: UsageAnalyticsPalette;
  message: string;
  tone?: "neutral" | "success" | "danger";
}) {
  const toneClass =
    tone === "danger"
      ? palette.emptyStateDanger ?? palette.emptyState
      : tone === "success"
        ? palette.emptyStateSuccess ?? palette.emptyState
        : palette.emptyState;
  return <div className={toneClass}>{message}</div>;
}

export const costBreakdownEntries = (totals: UsageTotals) => [
  { label: "Input", value: totals.inputCost },
  { label: "Output", value: totals.outputCost },
  { label: "Cache read", value: totals.cacheReadCost },
  { label: "Cache write", value: totals.cacheWriteCost },
];

export type UsageAnalyticsViewProps = {
  palette: UsageAnalyticsPalette;
  loading: boolean;
  costDaily: CostDailyRow[];
  byAgent: UsageAgentAggregate[];
  byModel: UsageModelAggregate[];
  statCards: UsageStatCardData[];
  /** When set, the stat cards render inside a titled section (ATM); bare grid otherwise (panel). */
  overview?: UsageSectionCopy & { action?: ReactNode; prelude?: ReactNode };
  daily: UsageSectionCopy & {
    maxBars?: number;
    loadingMessage: string;
    emptyMessage: string;
    footer?: ReactNode;
  };
  agents: UsageSectionCopy & {
    limit?: number;
    emptyMessage: string;
    rowTitle?: (entry: UsageAgentAggregate, index: number) => string;
    rowSecondary?: (entry: UsageAgentAggregate) => string | null;
    onSelect?: (agentId: string) => void;
  };
  models: UsageSectionCopy & {
    limit?: number;
    emptyMessage: string;
    rowTitle?: (entry: UsageModelAggregate, index: number) => string;
    rowSecondary?: (entry: UsageModelAggregate) => string | null;
  };
  afterStats?: ReactNode;
  beforeBreakdowns?: ReactNode;
  children?: ReactNode;
};

export function UsageAnalyticsView({
  palette,
  loading,
  costDaily,
  byAgent,
  byModel,
  statCards,
  overview,
  daily,
  agents,
  models,
  afterStats,
  beforeBreakdowns,
  children,
}: UsageAnalyticsViewProps) {
  const shownDaily = daily.maxBars ? costDaily.slice(-daily.maxBars) : costDaily;
  const chartMax = shownDaily.reduce((max, entry) => Math.max(max, entry.totalCost), 0);
  const agentRows = agents.limit ? byAgent.slice(0, agents.limit) : byAgent;
  const modelRows = models.limit ? byModel.slice(0, models.limit) : byModel;
  const onSelectAgent = agents.onSelect;

  const statsGrid = (
    <div className={palette.statGrid}>
      {statCards.map((card) => (
        <UsageStatCard
          key={card.label}
          palette={palette}
          label={card.label}
          value={card.value}
          hint={card.hint}
        />
      ))}
    </div>
  );

  return (
    <div className={palette.root}>
      {overview ? (
        <UsageSection
          palette={palette}
          title={overview.title}
          subtitle={overview.subtitle}
          action={overview.action}
        >
          {overview.prelude}
          {statsGrid}
        </UsageSection>
      ) : (
        statsGrid
      )}

      {afterStats}

      <UsageSection palette={palette} title={daily.title} subtitle={daily.subtitle}>
        {loading && shownDaily.length === 0 ? (
          <UsageEmptyState palette={palette} message={daily.loadingMessage} />
        ) : shownDaily.length === 0 ? (
          <UsageEmptyState palette={palette} message={daily.emptyMessage} />
        ) : (
          <div className={palette.barsRow}>
            {shownDaily.map((entry) => {
              const heightPct = chartMax > 0 ? (entry.totalCost / chartMax) * 100 : 0;
              return (
                <div key={entry.date} className={palette.barColumn}>
                  <div className={palette.barValue}>{formatCurrency(entry.totalCost)}</div>
                  <div className={palette.barTrack}>
                    <div
                      className={palette.barFill}
                      style={{ height: `${Math.max(palette.barMinHeightPct, heightPct)}%` }}
                      title={`${entry.date} · ${formatCurrency(entry.totalCost)}`}
                    />
                  </div>
                  <div className={palette.barDate}>{entry.date.slice(5)}</div>
                </div>
              );
            })}
          </div>
        )}
        {daily.footer}
      </UsageSection>

      {beforeBreakdowns}

      <div className={palette.breakdownGroup}>
        <UsageSection palette={palette} title={agents.title} subtitle={agents.subtitle}>
          <div className={palette.list}>
            {agentRows.map((entry, index) => (
              <UsageListRow
                key={entry.agentId}
                palette={palette}
                title={agents.rowTitle ? agents.rowTitle(entry, index) : entry.agentName}
                primary={formatCurrency(entry.totals.totalCost)}
                secondary={agents.rowSecondary ? agents.rowSecondary(entry) : null}
                onClick={onSelectAgent ? () => onSelectAgent(entry.agentId) : undefined}
              />
            ))}
            {agentRows.length === 0 ? (
              <UsageEmptyState palette={palette} message={agents.emptyMessage} />
            ) : null}
          </div>
        </UsageSection>

        <UsageSection palette={palette} title={models.title} subtitle={models.subtitle}>
          <div className={palette.list}>
            {modelRows.map((entry, index) => (
              <UsageListRow
                key={`${entry.provider ?? "unknown"}:${entry.model ?? "unknown"}`}
                palette={palette}
                title={
                  models.rowTitle
                    ? models.rowTitle(entry, index)
                    : `${entry.provider ?? "unknown"} / ${entry.model ?? "unknown"}`
                }
                primary={formatCurrency(entry.totals.totalCost)}
                secondary={models.rowSecondary ? models.rowSecondary(entry) : null}
              />
            ))}
            {modelRows.length === 0 ? (
              <UsageEmptyState palette={palette} message={models.emptyMessage} />
            ) : null}
          </div>
        </UsageSection>
      </div>

      {children}
    </div>
  );
}
