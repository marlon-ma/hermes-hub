import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

// 30-day runtime usage insights, read from runtime_usage_daily (filled once a
// day by the worker running the vendored runtime's own insights engine
// in-container — aggregates only, never content).
// scope=user    → the caller's personal runtime rows (RLS: owner-only).
// scope=company → the shared company runtime, via an admin-gated definer RPC.
//                 Personal runtimes are excluded from that rollup by
//                 construction: personal assistants report usage only to
//                 their owners.

export type UsageDay = { day: string; turns: number };

export type UsageTool = { name: string; count: number };

export type UsageModelShare = {
  model: string;
  tokens: number;
  share: number;
  costStatus: string | null;
};

export type UsageInsights = {
  scope: "user" | "company";
  empty: boolean;
  days: UsageDay[];
  totals: {
    turns: number;
    tokensIn: number;
    tokensOut: number;
    estCostUsd: number | null;
    costStatus: "estimated" | "included" | "unknown" | null;
  };
  topTools: UsageTool[];
  modelBreakdown: UsageModelShare[];
};

type DailyRow = {
  day: string;
  turns: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  est_cost_usd: number | string | null;
  cost_status: string | null;
  top_tools: unknown;
  model_breakdown: unknown;
};

function numeric(value: number | string | null): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTools(value: unknown): UsageTool[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .filter((item) => typeof item.name === "string" && typeof item.count === "number")
    .map((item) => ({ name: item.name as string, count: item.count as number }));
}

function parseModels(value: unknown): UsageModelShare[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .filter((item) => typeof item.model === "string")
    .map((item) => ({
      model: item.model as string,
      tokens: typeof item.tokens === "number" ? item.tokens : 0,
      share: typeof item.share === "number" ? item.share : 0,
      costStatus: typeof item.cost_status === "string" ? item.cost_status : null,
    }));
}

function summarize(rows: DailyRow[], scope: "user" | "company"): UsageInsights {
  let turns = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;
  let anyPricedDay = false;
  const statuses = new Set<string>();
  const days: UsageDay[] = [];
  let topTools: UsageTool[] = [];
  let modelBreakdown: UsageModelShare[] = [];
  for (const row of rows) {
    turns += row.turns ?? 0;
    tokensIn += row.tokens_in ?? 0;
    tokensOut += row.tokens_out ?? 0;
    const dayCost = numeric(row.est_cost_usd);
    if (dayCost !== null) {
      cost += dayCost;
      anyPricedDay = true;
    }
    if (row.cost_status) statuses.add(row.cost_status);
    days.push({ day: row.day, turns: row.turns ?? 0 });
    // Trailing-30d snapshots ride the newest row that has them; rows are
    // ordered by day, so the last hit wins.
    const tools = parseTools(row.top_tools);
    if (tools.length > 0) topTools = tools;
    const models = parseModels(row.model_breakdown);
    if (models.length > 0) modelBreakdown = models;
  }
  const costStatus = statuses.has("estimated")
    ? "estimated"
    : statuses.has("included")
      ? "included"
      : statuses.has("unknown")
        ? "unknown"
        : null;
  return {
    scope,
    empty: rows.length === 0,
    days,
    totals: {
      turns,
      tokensIn,
      tokensOut,
      estCostUsd: anyPricedDay ? Math.round(cost * 100) / 100 : null,
      costStatus,
    },
    topTools,
    modelBreakdown,
  };
}

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const url = new URL(request.url);
    const scope = url.searchParams.get("scope") === "company" ? "company" : "user";
    const supabase = await createClient();

    if (scope === "user") {
      const start = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const { data, error } = await supabase
        .from("runtime_usage_daily")
        .select("day,turns,tokens_in,tokens_out,est_cost_usd,cost_status,top_tools,model_breakdown")
        .eq("user_id", identity.userId)
        .gte("day", start)
        .order("day", { ascending: true });
      if (error) {
        return NextResponse.json({ error: "Usage is unavailable right now." }, { status: 502 });
      }
      return NextResponse.json(summarize((data ?? []) as DailyRow[], "user"));
    }

    const { data, error } = await supabase.rpc("runtime_usage_org_rollup");
    if (error) {
      const denied = error.code === "42501";
      return NextResponse.json(
        { error: denied ? "Workspace admin access is required." : "Usage is unavailable right now." },
        { status: denied ? 403 : 502 },
      );
    }
    return NextResponse.json(summarize((data ?? []) as DailyRow[], "company"));
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Usage is unavailable right now." }, { status: 502 });
  }
}
