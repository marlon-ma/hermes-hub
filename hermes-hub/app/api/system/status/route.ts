import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import type {
  CardResult,
  JobFailure,
  JobStatusCount,
  RuntimeRow,
  SlackRelayStatus,
  SystemStatus,
  WorkerRow,
} from "@/components/system-status";
import {
  personalSlackConfig,
  summarizeSlackDeliveries,
  UNPINNED_WORKSPACE_WARNING,
} from "@/lib/hermes/personal-slack";

export const runtime = "nodejs";

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

const JOB_WINDOW_HOURS = 24;

/**
 * Read-only health signals for the admin `/system` page. Every query runs under the
 * caller's existing RLS — this route reads nothing an admin could not already read.
 *
 * Each signal is wrapped so one failing query never blanks the page (the worker being
 * down is exactly when this page is needed). Job *codes* are surfaced, never the
 * `message` column, which is insert-only and holds conversation content.
 */
export async function GET() {
  let identity;
  try {
    identity = await requireDashboardIdentity();
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "System status is unavailable." }, { status: 502 });
  }

  // Admins and security admins only. 404 for everyone else — do not advertise the page.
  if (identity.role !== "admin" && identity.role !== "security_admin") {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }

  const supabase = await createClient();
  const organizationId = identity.organizationId;

  const [worker, runtimes, jobs, kanban, slack] = await Promise.allSettled([
    loadWorker(supabase, organizationId),
    loadRuntimes(supabase, organizationId),
    loadJobs(supabase, organizationId),
    loadKanban(supabase, organizationId),
    loadSlackRelay(supabase, identity.userId),
  ]);

  const status: SystemStatus = {
    generatedAt: new Date().toISOString(),
    worker: toCard(worker, "Worker heartbeat could not be read."),
    runtimes: toCard(runtimes, "Runtime instances could not be read."),
    jobs: toCard(jobs, "Runtime jobs could not be read."),
    kanban: toCard(kanban, "Kanban sync could not be read."),
    slack: toCard(slack, "Slack delivery history could not be read."),
  };

  return NextResponse.json(status);
}

function toCard<T>(settled: PromiseSettledResult<T>, fallback: string): CardResult<T> {
  if (settled.status === "fulfilled") return { ok: true, data: settled.value };
  const reason = settled.reason;
  const message = reason instanceof Error && reason.message ? reason.message : fallback;
  return { ok: false, error: message };
}

async function loadWorker(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<{ rows: WorkerRow[]; newestSeenAt: string | null }> {
  const { data, error } = await supabase
    .from("runtime_workers")
    .select("name,status,last_seen_at")
    .eq("organization_id", organizationId)
    .order("last_seen_at", { ascending: false, nullsFirst: false })
    .limit(12);
  if (error) throw new Error(error.message);
  const rows: WorkerRow[] = (data ?? []).map((row) => ({
    name: row.name,
    status: row.status,
    lastSeenAt: row.last_seen_at,
  }));
  return { rows, newestSeenAt: rows.find((row) => row.lastSeenAt)?.lastSeenAt ?? null };
}

async function loadRuntimes(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<{ rows: RuntimeRow[] }> {
  const { data, error } = await supabase
    .from("runtime_instances")
    .select("id,workspace_mode,status,deployment_mode,generation,last_seen_at")
    .eq("organization_id", organizationId)
    .order("last_seen_at", { ascending: false, nullsFirst: false })
    .limit(24);
  if (error) throw new Error(error.message);
  const rows: RuntimeRow[] = (data ?? []).map((row) => ({
    id: row.id,
    workspaceMode: row.workspace_mode,
    status: row.status,
    deploymentMode: row.deployment_mode,
    generation: row.generation,
    lastSeenAt: row.last_seen_at,
  }));
  return { rows };
}

async function loadJobs(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<{ windowHours: number; total: number; byStatus: JobStatusCount[]; failures: JobFailure[] }> {
  const since = new Date(Date.now() - JOB_WINDOW_HOURS * 60 * 60_000).toISOString();
  // Select `error` (a short failure code), never `message` — that column holds content.
  const { data, error } = await supabase
    .from("runtime_jobs")
    .select("status,error")
    .eq("organization_id", organizationId)
    .gte("created_at", since)
    .limit(2000);
  if (error) throw new Error(error.message);

  const statusCounts = new Map<string, number>();
  const failureCounts = new Map<string, number>();
  for (const row of data ?? []) {
    statusCounts.set(row.status, (statusCounts.get(row.status) ?? 0) + 1);
    if (row.status === "failed") {
      const code = errorCode(row.error);
      failureCounts.set(code, (failureCounts.get(code) ?? 0) + 1);
    }
  }

  const byStatus: JobStatusCount[] = [...statusCounts.entries()]
    .map(([status, count]) => ({ status, count }))
    .sort((a, b) => b.count - a.count);
  const failures: JobFailure[] = [...failureCounts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count);

  return { windowHours: JOB_WINDOW_HOURS, total: data?.length ?? 0, byStatus, failures };
}

async function loadKanban(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<{ latestSyncedAt: string | null; count: number }> {
  // The Kanban mirror is runtime_agent_tasks (freshness column synced_at) —
  // the first-draft `tasks` table never received a row and is dropped by
  // migration 20260807235000.
  const latest = await supabase
    .from("runtime_agent_tasks")
    .select("synced_at")
    .eq("organization_id", organizationId)
    .order("synced_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latest.error) throw new Error(latest.error.message);
  const total = await supabase
    .from("runtime_agent_tasks")
    .select("id", { count: "exact", head: true })
    .eq("organization_id", organizationId);
  if (total.error) throw new Error(total.error.message);
  return { latestSyncedAt: latest.data?.synced_at ?? null, count: total.count ?? 0 };
}

/**
 * Slack relay health off personal_slack_deliveries. RLS keeps this to the
 * caller's own deliveries — like the runtime cards, it reflects *your* relay,
 * and the page footnote says so.
 */
async function loadSlackRelay(
  supabase: SupabaseClient,
  userId: string,
): Promise<SlackRelayStatus> {
  const { data, error } = await supabase
    .from("personal_slack_deliveries")
    .select("status,error_code,created_at,delivered_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw new Error(error.message);
  const health = summarizeSlackDeliveries(data ?? []);
  const workspaceWarning = personalSlackConfig().teamId ? null : UNPINNED_WORKSPACE_WARNING;
  return { ...health, workspaceWarning };
}

/**
 * Reduce a free-form job error to a compact, non-sensitive code: the classifier prefix
 * (before the first `:`) of the first line, capped so no long text can leak through.
 */
function errorCode(raw: string | null): string {
  if (!raw) return "unknown";
  const firstLine = raw.split("\n", 1)[0].trim();
  if (!firstLine) return "unknown";
  const head = firstLine.split(":", 1)[0].trim();
  return (head || firstLine).slice(0, 80);
}
