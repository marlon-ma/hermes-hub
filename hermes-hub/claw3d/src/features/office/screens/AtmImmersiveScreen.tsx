"use client";

import { Landmark, RefreshCw, Wallet } from "lucide-react";
import { useMemo } from "react";
import { RunningAvatarLoader } from "@/features/agents/components/RunningAvatarLoader";
import { ImmersiveShell } from "@/features/office/components/ImmersiveShell";
import {
  costBreakdownEntries,
  UsageAnalyticsView,
  UsageEmptyState,
  UsageListRow,
  UsageSection,
  UsageStatCard,
  type UsageAnalyticsPalette,
} from "@/features/office/components/UsageAnalyticsView";
import {
  type OfficeUsageAnalyticsParams,
  useOfficeUsageAnalyticsViewModel,
} from "@/features/office/hooks/useOfficeUsageAnalyticsViewModel";
import {
  formatCurrency,
  formatNumber,
  toDateInputValue,
} from "@/lib/office/usageAnalyticsPresentation";

const atmPalette: UsageAnalyticsPalette = {
  root: "mt-7 space-y-6",
  section: "rounded-[28px] border border-[#7dfff0]/16 bg-black/20 p-6",
  sectionHeader: "flex items-start justify-between gap-4",
  sectionTitle: "text-[12px] uppercase tracking-[0.24em] text-[#8cfff3]/64",
  sectionSubtitle: "mt-2 text-[14px] text-[#d8fff7]/74",
  sectionBody: "mt-5",
  statGrid: "grid grid-cols-2 gap-3 xl:grid-cols-4",
  statCard: "rounded-2xl border border-[#7dfff0]/10 bg-[#031314]/78 px-4 py-3",
  statCardLabel: "text-[11px] uppercase tracking-[0.18em] text-[#7addcf]/58",
  statCardValue: "mt-2 text-[16px] text-[#e4fff9]",
  statCardHint: "mt-1 text-[11px] text-[#8cdcd1]/66",
  barsRow: "grid grid-cols-7 gap-3",
  barColumn: "flex min-w-0 flex-col items-center gap-3",
  barValue: "text-center text-[11px] uppercase tracking-[0.12em] text-[#9dfef0]/68",
  barTrack:
    "flex h-[230px] w-full items-end rounded-[20px] border border-[#7dfff0]/10 bg-[#041315]/86 p-2",
  barFill:
    "w-full rounded-[14px] bg-[linear-gradient(180deg,#7effef_0%,#2cd3bf_100%)] shadow-[0_0_18px_rgba(85,255,231,0.32)]",
  barDate: "text-[11px] uppercase tracking-[0.16em] text-[#7bd9cd]/72",
  barMinHeightPct: 8,
  list: "space-y-3",
  listRow:
    "flex items-center justify-between gap-4 rounded-2xl border border-[#7dfff0]/10 bg-[#031314]/78 px-4 py-3",
  listRowTitle: "truncate text-[13px] uppercase tracking-[0.12em] text-[#dffef8]",
  listRowSecondary: "mt-1 text-[11px] text-[#8cdcd1]/66",
  listRowPrimary: "shrink-0 text-right text-[15px] text-[#d9fff8]",
  emptyState:
    "rounded-2xl border border-[#7dfff0]/10 bg-[#031314]/78 px-4 py-4 text-[13px] text-[#b6fff7]/70",
  emptyStateSuccess:
    "rounded-2xl border border-emerald-400/25 bg-emerald-500/10 px-4 py-4 text-[13px] text-emerald-100",
  emptyStateDanger:
    "rounded-2xl border border-rose-400/30 bg-rose-500/12 px-4 py-4 text-[13px] text-rose-100",
  breakdownGroup: "grid grid-cols-1 gap-6 xl:grid-cols-2",
};

export function AtmImmersiveScreen(props: OfficeUsageAnalyticsParams) {
  const { usage, settingsLoaded, startDate, endDate, setStartDate, setEndDate } =
    useOfficeUsageAnalyticsViewModel(props);

  const overviewCards = useMemo(
    () => [
      { label: "Total Spend", value: formatCurrency(usage.totals.totalCost) },
      { label: "Total Tokens", value: formatNumber(usage.totals.totalTokens) },
      { label: "Sessions", value: formatNumber(usage.sessions.length) },
      { label: "Messages", value: formatNumber(usage.aggregates.messages.total) },
      { label: "Tool Calls", value: formatNumber(usage.aggregates.tools.totalCalls) },
      { label: "Unique Tools", value: formatNumber(usage.aggregates.tools.uniqueTools) },
      { label: "Errors", value: formatNumber(usage.aggregates.messages.errors) },
      {
        label: "Avg Session Cost",
        value:
          usage.sessions.length > 0
            ? formatCurrency(usage.totals.totalCost / usage.sessions.length)
            : formatCurrency(0),
      },
    ],
    [usage],
  );
  const recentSessions = useMemo(
    () =>
      [...usage.sessions]
        .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
        .slice(0, 18),
    [usage.sessions],
  );
  const selectedRangeLabel = useMemo(() => {
    const now = new Date();
    const end = toDateInputValue(now);
    const lastWeek = new Date(now);
    lastWeek.setDate(lastWeek.getDate() - 6);
    const lastMonth = new Date(now);
    lastMonth.setDate(lastMonth.getDate() - 29);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    if (startDate === toDateInputValue(lastWeek) && endDate === end) return "7D";
    if (startDate === toDateInputValue(lastMonth) && endDate === end) return "30D";
    if (startDate === toDateInputValue(monthStart) && endDate === end) return "MTD";
    return "Custom";
  }, [endDate, startDate]);

  const setQuickRange = (days: number | "mtd") => {
    const end = new Date();
    const start = new Date(end);
    if (days === "mtd") {
      start.setDate(1);
    } else {
      start.setDate(start.getDate() - (days - 1));
    }
    setStartDate(toDateInputValue(start));
    setEndDate(toDateInputValue(end));
  };

  return (
    <ImmersiveShell
      label="Treasury ATM"
      className="absolute inset-0 overflow-y-auto bg-[radial-gradient(circle_at_top,#113a3d_0%,#071719_45%,#020607_100%)] text-[#d6fff7]"
    >
      <div className="pointer-events-none absolute inset-0 opacity-20 [background-image:linear-gradient(rgba(130,255,228,0.08)_1px,transparent_1px),linear-gradient(90deg,rgba(130,255,228,0.08)_1px,transparent_1px)] [background-size:22px_22px]" />
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,transparent_55%,rgba(0,0,0,0.34)_100%)]" />
      <div className="relative flex min-h-full flex-col px-10 py-8 pb-14">
        <div className="flex items-start justify-between gap-6">
          <div>
            <div className="flex items-center gap-3 text-[12px] uppercase tracking-[0.32em] text-[#83fff0]/70">
              <Landmark className="h-4 w-4" />
              OpenClaw Treasury ATM
            </div>
            <div className="mt-3 text-[13px] uppercase tracking-[0.24em] text-[#7ddfd2]/62">
              Token Usage Ledger
            </div>
            <div className="mt-2 text-[44px] font-semibold tracking-[0.08em] text-[#dbfff6]">
              {formatNumber(usage.totals.totalTokens)}
            </div>
            <div className="mt-2 text-[15px] uppercase tracking-[0.28em] text-[#89fff1]/72">
              Total tokens used
            </div>
            <div className="mt-4 inline-flex items-center rounded-full border border-[#7cffef]/20 bg-black/20 px-4 py-2 text-[13px] uppercase tracking-[0.24em] text-[#bafff7]/85">
              USD equivalent {formatCurrency(usage.totals.totalCost)}
            </div>
          </div>
          <div className="w-[320px] rounded-[24px] border border-[#7dfff0]/18 bg-black/22 p-5 shadow-[0_18px_50px_rgba(0,0,0,0.34)]">
            <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.24em] text-[#88fff1]/62">
              <Wallet className="h-4 w-4" />
              Account summary
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {[
                { label: "7D", value: 7 },
                { label: "30D", value: 30 },
                { label: "MTD", value: "mtd" as const },
              ].map((range) => (
                <button
                  key={range.label}
                  type="button"
                  onClick={() => setQuickRange(range.value)}
                  className={`rounded-full border px-3 py-1.5 text-[10px] uppercase tracking-[0.22em] transition-colors ${
                    selectedRangeLabel === range.label
                      ? "border-[#8efff2]/40 bg-[#0d3034] text-[#dffff8]"
                      : "border-[#7dfff0]/16 bg-[#041315] text-[#8ffff3]/68 hover:border-[#7dfff0]/30 hover:text-[#dffff8]"
                  }`}
                >
                  {range.label}
                </button>
              ))}
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              {costBreakdownEntries(usage.totals).map((entry) => (
                <UsageStatCard
                  key={entry.label}
                  palette={atmPalette}
                  label={entry.label}
                  value={formatCurrency(entry.value)}
                />
              ))}
            </div>
            <div className="mt-4 rounded-2xl border border-[#7dfff0]/12 bg-[#031314]/80 px-4 py-3 text-[12px] uppercase tracking-[0.18em] text-[#9ffef0]/76">
              {usage.lastRefreshedAt
                ? `Last refresh ${new Date(usage.lastRefreshedAt).toLocaleTimeString()}`
                : settingsLoaded
                  ? "Awaiting first usage snapshot"
                  : "Loading account preferences"}
            </div>
          </div>
        </div>

        <UsageAnalyticsView
          palette={atmPalette}
          loading={usage.loading}
          costDaily={usage.costDaily}
          byAgent={usage.aggregates.byAgent}
          byModel={usage.aggregates.byModel}
          statCards={overviewCards}
          overview={{
            title: "Usage Overview",
            subtitle: "Expanded OpenClaw expense data for the selected ledger window.",
            action: (
              <button
                type="button"
                onClick={() => void usage.refresh()}
                className="inline-flex items-center gap-2 rounded-full border border-[#7dfff0]/24 bg-[#072528] px-4 py-2 text-[11px] uppercase tracking-[0.22em] text-[#b7fff8] transition-colors hover:border-[#7dfff0]/40 hover:bg-[#0a3035]"
              >
                {usage.loading ? (
                  <RunningAvatarLoader size={16} trackWidth={32} inline />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                Refresh
              </button>
            ),
            prelude: usage.error ? (
              <UsageEmptyState palette={atmPalette} message={usage.error} tone="danger" />
            ) : null,
          }}
          daily={{
            title: "Daily Withdrawals",
            subtitle: "Recent cost movement across the last seven days.",
            maxBars: 7,
            loadingMessage: "Loading ATM ledger.",
            emptyMessage: "No token spend recorded for the current ledger window.",
          }}
          beforeBreakdowns={
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
              <UsageSection
                palette={atmPalette}
                title="Activity By Day"
                subtitle="Daily tokens, cost, messages, tool calls, and errors."
              >
                <div className={atmPalette.list}>
                  {usage.aggregates.daily.map((entry) => (
                    <UsageListRow
                      key={entry.date}
                      palette={atmPalette}
                      title={entry.date}
                      primary={`${formatCurrency(entry.cost)} · ${formatNumber(entry.tokens)} tokens`}
                      secondary={`${formatNumber(entry.messages)} messages · ${formatNumber(entry.toolCalls)} tool calls · ${formatNumber(entry.errors)} errors`}
                    />
                  ))}
                  {usage.aggregates.daily.length === 0 ? (
                    <UsageEmptyState
                      palette={atmPalette}
                      message="No daily activity rows available yet."
                    />
                  ) : null}
                </div>
              </UsageSection>

              <UsageSection
                palette={atmPalette}
                title="Budget Alerts"
                subtitle="Threshold warnings for daily, monthly, and per-agent spend."
              >
                <div className={atmPalette.list}>
                  {usage.budgetAlerts.map((alert) => (
                    <div
                      key={alert.key}
                      className={`rounded-2xl border px-4 py-4 text-[13px] ${
                        alert.severity === "danger"
                          ? "border-rose-400/35 bg-rose-500/12 text-rose-100"
                          : "border-amber-300/30 bg-amber-400/12 text-amber-50"
                      }`}
                    >
                      <div className="text-[11px] uppercase tracking-[0.18em] opacity-70">
                        {alert.label}
                      </div>
                      <div className="mt-2 text-[16px]">
                        {formatCurrency(alert.currentUsd)} / {formatCurrency(alert.limitUsd)}.
                      </div>
                    </div>
                  ))}
                  {usage.budgetAlerts.length === 0 ? (
                    <UsageEmptyState
                      palette={atmPalette}
                      message="Budget thresholds are healthy for the current ATM ledger window."
                      tone="success"
                    />
                  ) : null}
                </div>
              </UsageSection>
            </div>
          }
          agents={{
            title: "Agent Expenses",
            subtitle: "All agents ranked by total spend.",
            emptyMessage: "No agent token activity yet.",
            rowTitle: (entry, index) =>
              `Account ${String(index + 1).padStart(2, "0")} · ${entry.agentName}`,
            rowSecondary: (entry) => `${formatNumber(entry.totals.totalTokens)} tokens`,
          }}
          models={{
            title: "Model Expenses",
            subtitle: "Provider and model spend breakdown.",
            emptyMessage: "No model cost routes recorded yet.",
            rowTitle: (entry, index) =>
              `Route ${String(index + 1).padStart(2, "0")} · ${entry.provider ?? "unknown"} / ${entry.model ?? "unknown"}`,
            rowSecondary: (entry) => `${formatNumber(entry.totals.totalTokens)} tokens`,
          }}
        >
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <UsageSection
              palette={atmPalette}
              title="Tool Usage"
              subtitle="All tools observed in the selected sessions."
            >
              <div className={atmPalette.list}>
                {usage.aggregates.tools.tools.map((tool, index) => (
                  <UsageListRow
                    key={tool.name}
                    palette={atmPalette}
                    title={`Tool ${String(index + 1).padStart(2, "0")} · ${tool.name}`}
                    primary={formatNumber(tool.count)}
                    secondary="total invocations"
                  />
                ))}
                {usage.aggregates.tools.tools.length === 0 ? (
                  <UsageEmptyState
                    palette={atmPalette}
                    message="No tool usage has been recorded yet."
                  />
                ) : null}
              </div>
            </UsageSection>

            <UsageSection
              palette={atmPalette}
              title="Message Totals"
              subtitle="Conversation activity across all selected sessions."
            >
              <div className="grid grid-cols-2 gap-3">
                <UsageStatCard
                  palette={atmPalette}
                  label="All Messages"
                  value={formatNumber(usage.aggregates.messages.total)}
                />
                <UsageStatCard
                  palette={atmPalette}
                  label="User"
                  value={formatNumber(usage.aggregates.messages.user)}
                />
                <UsageStatCard
                  palette={atmPalette}
                  label="Assistant"
                  value={formatNumber(usage.aggregates.messages.assistant)}
                />
                <UsageStatCard
                  palette={atmPalette}
                  label="Tool Results"
                  value={formatNumber(usage.aggregates.messages.toolResults)}
                />
              </div>
            </UsageSection>
          </div>

          <UsageSection
            palette={atmPalette}
            title="Recent Sessions"
            subtitle="Latest sessions with cost and token totals."
          >
            <div className={atmPalette.list}>
              {recentSessions.map((session) => (
                <UsageListRow
                  key={session.key}
                  palette={atmPalette}
                  title={session.label ?? session.agentName ?? session.key}
                  primary={`${formatCurrency(session.usage.totals.totalCost)} · ${formatNumber(
                    session.usage.totals.totalTokens,
                  )} tokens`}
                  secondary={`${session.provider ?? "unknown"} / ${session.model ?? "unknown"} · ${
                    session.updatedAt
                      ? new Date(session.updatedAt).toLocaleString()
                      : "no timestamp"
                  }`}
                />
              ))}
              {recentSessions.length === 0 ? (
                <UsageEmptyState
                  palette={atmPalette}
                  message="No sessions available for the selected range."
                />
              ) : null}
            </div>
          </UsageSection>
        </UsageAnalyticsView>
      </div>
    </ImmersiveShell>
  );
}
