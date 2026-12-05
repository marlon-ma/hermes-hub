import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  costBreakdownEntries,
  UsageAnalyticsView,
  type UsageAnalyticsPalette,
  type UsageModelAggregate,
} from "@/features/office/components/UsageAnalyticsView";
import type {
  CostDailyRow,
  UsageAgentAggregate,
  UsageTotals,
} from "@/features/office/hooks/useUsageAnalytics";

const palette: UsageAnalyticsPalette = {
  root: "root",
  section: "section",
  sectionHeader: "section-header",
  sectionTitle: "section-title",
  sectionSubtitle: "section-subtitle",
  sectionBody: "section-body",
  statGrid: "stat-grid",
  statCard: "stat-card",
  statCardLabel: "stat-card-label",
  statCardValue: "stat-card-value",
  statCardHint: "stat-card-hint",
  barsRow: "bars-row",
  barColumn: "bar-column",
  barValue: "bar-value",
  barTrack: "bar-track",
  barFill: "bar-fill",
  barDate: "bar-date",
  barMinHeightPct: 4,
  list: "list",
  listRow: "list-row",
  listRowInteractive: "list-row-interactive",
  listRowTitle: "list-row-title",
  listRowSecondary: "list-row-secondary",
  listRowPrimary: "list-row-primary",
  emptyState: "empty-state",
  breakdownGroup: "breakdown-group",
};

const makeTotals = (overrides: Partial<UsageTotals> = {}): UsageTotals => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  totalCost: 0,
  inputCost: 0,
  outputCost: 0,
  cacheReadCost: 0,
  cacheWriteCost: 0,
  durationMs: 0,
  ...overrides,
});

const makeCostDaily = (date: string, totalCost: number): CostDailyRow => ({
  date,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  inputCost: 0,
  outputCost: 0,
  cacheReadCost: 0,
  cacheWriteCost: 0,
  totalCost,
});

const makeAgent = (agentId: string, agentName: string, totalCost: number): UsageAgentAggregate => ({
  agentId,
  agentName,
  totals: makeTotals({ totalCost }),
});

const makeModel = (
  provider: string | null,
  model: string | null,
  totalCost: number,
): UsageModelAggregate => ({
  provider,
  model,
  totals: makeTotals({ totalCost }),
});

const baseProps = {
  palette,
  loading: false,
  costDaily: [] as CostDailyRow[],
  byAgent: [] as UsageAgentAggregate[],
  byModel: [] as UsageModelAggregate[],
  statCards: [] as { label: string; value: string; hint?: string }[],
  daily: {
    title: "Daily Cost",
    loadingMessage: "Loading usage data.",
    emptyMessage: "No cost data in the selected range.",
  },
  agents: {
    title: "Top Agents",
    emptyMessage: "No agent spend data yet.",
  },
  models: {
    title: "Models",
    emptyMessage: "No model usage data yet.",
  },
};

describe("UsageAnalyticsView", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders stat cards with hints and section empty states", () => {
    render(
      createElement(UsageAnalyticsView, {
        ...baseProps,
        statCards: [{ label: "Total Spend", value: "$12.00", hint: "Selected range." }],
      }),
    );

    expect(screen.getByText("Total Spend")).toBeInTheDocument();
    expect(screen.getByText("$12.00")).toBeInTheDocument();
    expect(screen.getByText("Selected range.")).toBeInTheDocument();
    expect(screen.getByText("No cost data in the selected range.")).toBeInTheDocument();
    expect(screen.getByText("No agent spend data yet.")).toBeInTheDocument();
    expect(screen.getByText("No model usage data yet.")).toBeInTheDocument();
  });

  it("shows the loading message only while loading with no daily rows", () => {
    const { rerender } = render(
      createElement(UsageAnalyticsView, { ...baseProps, loading: true }),
    );
    expect(screen.getByText("Loading usage data.")).toBeInTheDocument();

    rerender(
      createElement(UsageAnalyticsView, {
        ...baseProps,
        loading: true,
        costDaily: [makeCostDaily("2026-08-24", 3)],
      }),
    );
    expect(screen.queryByText("Loading usage data.")).not.toBeInTheDocument();
    expect(screen.getByText("08-24")).toBeInTheDocument();
  });

  it("limits daily bars to the most recent maxBars entries", () => {
    render(
      createElement(UsageAnalyticsView, {
        ...baseProps,
        costDaily: [
          makeCostDaily("2026-08-21", 1),
          makeCostDaily("2026-08-22", 2),
          makeCostDaily("2026-08-23", 4),
        ],
        daily: { ...baseProps.daily, maxBars: 2 },
      }),
    );

    expect(screen.queryByText("08-21")).not.toBeInTheDocument();
    expect(screen.getByText("08-22")).toBeInTheDocument();
    expect(screen.getByText("08-23")).toBeInTheDocument();
  });

  it("renders clickable agent rows honoring the limit and onSelect", () => {
    const onSelect = vi.fn();
    render(
      createElement(UsageAnalyticsView, {
        ...baseProps,
        byAgent: [makeAgent("a1", "Alpha", 9), makeAgent("a2", "Beta", 5)],
        agents: { ...baseProps.agents, limit: 1, onSelect },
      }),
    );

    expect(screen.queryByText("Beta")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }));
    expect(onSelect).toHaveBeenCalledWith("a1");
  });

  it("uses custom row titles and default model titles", () => {
    render(
      createElement(UsageAnalyticsView, {
        ...baseProps,
        byAgent: [makeAgent("a1", "Alpha", 9)],
        byModel: [makeModel("openrouter", "deepseek", 2), makeModel(null, null, 1)],
        agents: {
          ...baseProps.agents,
          rowTitle: (entry: UsageAgentAggregate, index: number) =>
            `Account ${index + 1} · ${entry.agentName}`,
          rowSecondary: () => "42 tokens",
        },
      }),
    );

    expect(screen.getByText("Account 1 · Alpha")).toBeInTheDocument();
    expect(screen.getByText("42 tokens")).toBeInTheDocument();
    expect(screen.getByText("openrouter / deepseek")).toBeInTheDocument();
    expect(screen.getByText("unknown / unknown")).toBeInTheDocument();
  });

  it("wraps stat cards in a titled overview section when provided", () => {
    render(
      createElement(UsageAnalyticsView, {
        ...baseProps,
        overview: { title: "Usage Overview", subtitle: "Ledger window." },
      }),
    );

    expect(screen.getByText("Usage Overview")).toBeInTheDocument();
    expect(screen.getByText("Ledger window.")).toBeInTheDocument();
  });
});

describe("costBreakdownEntries", () => {
  it("maps the four cost buckets in display order", () => {
    const entries = costBreakdownEntries(
      makeTotals({ inputCost: 1, outputCost: 2, cacheReadCost: 3, cacheWriteCost: 4 }),
    );
    expect(entries).toEqual([
      { label: "Input", value: 1 },
      { label: "Output", value: 2 },
      { label: "Cache read", value: 3 },
      { label: "Cache write", value: 4 },
    ]);
  });
});
