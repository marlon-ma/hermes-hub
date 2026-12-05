import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

// Month-to-date model spend, aggregated from model_usage_rollups (which the
// runtime worker fills hourly from the gateway's droplet-local ledger).
// scope=user    → the caller's own rows (their Saad — RLS enforces ownership).
// scope=company → org totals via a definer RPC; company-paid traffic only,
//                 BYO-key (source='personal') rows never counted. Admins may
//                 additionally ask for the per-member breakdown (&members=1);
//                 the RPC itself rejects non-admins.

export type ModelUsageMember = {
  memberId: string | null;
  email: string | null;
  requests: number;
  estCostUsd: number | null;
  approximate: boolean;
};

export type ModelUsageSummary = {
  scope: "user" | "company";
  month: string;
  requests: number;
  estCostUsd: number | null;
  /** True when some calls had unparseable usage or an unpriced model — the UI renders '~'. */
  approximate: boolean;
  topModel: string | null;
  members?: ModelUsageMember[];
};

function monthStartUtc(): { month: string; start: string } {
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return { month, start: `${month}-01` };
}

type RollupRow = {
  model: string | null;
  requests: number | null;
  unmetered_requests: number | null;
  est_cost_usd: number | string | null;
};

function numeric(value: number | string | null): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function summarizeRows(rows: RollupRow[], month: string): ModelUsageSummary {
  let requests = 0;
  let unmetered = 0;
  let cost = 0;
  let pricedRequests = 0;
  const byModel = new Map<string, number>();
  for (const row of rows) {
    const rowRequests = row.requests ?? 0;
    requests += rowRequests;
    unmetered += row.unmetered_requests ?? 0;
    const rowCost = numeric(row.est_cost_usd);
    if (rowCost !== null) {
      cost += rowCost;
      pricedRequests += rowRequests;
    }
    if (row.model) byModel.set(row.model, (byModel.get(row.model) ?? 0) + rowRequests);
  }
  const topModel = [...byModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    scope: "user",
    month,
    requests,
    estCostUsd: pricedRequests > 0 ? Math.round(cost * 100) / 100 : null,
    approximate: unmetered > 0 || pricedRequests < requests,
    topModel,
  };
}

async function memberEmails(organizationId: string): Promise<Map<string, string>> {
  const supabase = await createClient();
  const { data } = await supabase.rpc("list_company_people", {
    target_organization_id: organizationId,
  });
  const emails = new Map<string, string>();
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    if (typeof row.user_id === "string" && typeof row.email === "string") {
      emails.set(row.user_id, row.email);
    }
  }
  return emails;
}

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const url = new URL(request.url);
    const scope = url.searchParams.get("scope") === "company" ? "company" : "user";
    const wantMembers = url.searchParams.get("members") === "1";
    const { month, start } = monthStartUtc();
    const supabase = await createClient();

    if (scope === "user") {
      const { data, error } = await supabase
        .from("model_usage_rollups")
        .select("model,requests,unmetered_requests,est_cost_usd")
        .eq("user_id", identity.userId)
        .gte("day", start);
      if (error) {
        return NextResponse.json({ error: "Usage is unavailable right now." }, { status: 502 });
      }
      return NextResponse.json(summarizeRows((data ?? []) as RollupRow[], month));
    }

    const { data, error } = await supabase.rpc("model_usage_company_summary");
    if (error) {
      const denied = error.code === "42501";
      return NextResponse.json(
        { error: denied ? "Workspace membership is required." : "Usage is unavailable right now." },
        { status: denied ? 403 : 502 },
      );
    }
    const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined;
    const requests = Number(row?.requests ?? 0);
    const unmetered = Number(row?.unmetered_requests ?? 0);
    const pricedRequests = Number(row?.priced_requests ?? 0);
    const cost = numeric((row?.est_cost_usd ?? null) as number | string | null);
    const summary: ModelUsageSummary = {
      scope: "company",
      month,
      requests,
      estCostUsd: cost !== null ? Math.round(cost * 100) / 100 : null,
      approximate: unmetered > 0 || pricedRequests < requests,
      topModel: typeof row?.top_model === "string" ? row.top_model : null,
    };

    if (wantMembers) {
      // Admin-gated inside the RPC; a 403 there just omits the breakdown so
      // the shared summary still renders for non-admin callers.
      const { data: memberRows, error: memberError } = await supabase.rpc(
        "model_usage_member_breakdown",
      );
      if (!memberError && Array.isArray(memberRows)) {
        const emails = await memberEmails(identity.organizationId);
        summary.members = (memberRows as Record<string, unknown>[]).map((member) => {
          const memberId = typeof member.member_id === "string" ? member.member_id : null;
          const memberCost = numeric((member.est_cost_usd ?? null) as number | string | null);
          const memberRequests = Number(member.requests ?? 0);
          return {
            memberId,
            email: memberId ? emails.get(memberId) ?? null : null,
            requests: memberRequests,
            estCostUsd: memberCost !== null ? Math.round(memberCost * 100) / 100 : null,
            approximate: Number(member.unmetered_requests ?? 0) > 0 || memberCost === null,
          };
        });
      }
    }
    return NextResponse.json(summary);
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Usage is unavailable right now." }, { status: 502 });
  }
}
