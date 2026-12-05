import "server-only";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { getWorkerBoards } from "@/lib/hermes/worker-bridge";

export type NativeExecution = { id: string; kind: "cron" | "kanban"; runtimeId: string; profile: string; board: string; jobId?: string; taskId?: string; title?: string; status: string; startedAt: string | null; finishedAt: string | null; summary?: string | null; error?: string | null };
export type ExecutionHistory = { runs: NativeExecution[]; unavailable: string[] };
const name = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const base = (process.env.HERMES_WORKER_BRIDGE_URL ?? "http://127.0.0.1:8788").replace(/\/+$/, "");

/** Authorization precedes every host read. Actual task_runs.profile owns a run,
 * even when the card's present assignee changed. No filename joins are made. */
export async function loadAgentExecutionHistory(identity: DashboardIdentity, installationId: string): Promise<ExecutionHistory> {
  if (!uuid.test(installationId)) throw Error("Invalid installation");
  const db = await createClient();
  const { data: installation, error } = await db.from("agent_installations").select("id,runtime_id,profile")
    .eq("id", installationId).eq("owner_user_id", identity.userId).eq("organization_id", identity.organizationId).eq("status", "active").maybeSingle();
  if (error || !installation || !uuid.test(installation.runtime_id) || !name.test(installation.profile)) throw Error("Execution access unavailable");
  const { data: scopes, error: scopeError } = await db.rpc("list_runtime_routine_profiles", { target_runtime_id: installation.runtime_id });
  if (scopeError || !Array.isArray(scopes) || !scopes.some(row => row.installation_id === installationId && row.profile === installation.profile)) throw Error("Execution access unavailable");
  const { data: owner, error: ownerError } = await db.from("runtime_instances").select("id").eq("id", installation.runtime_id)
    .eq("user_id", identity.userId).eq("organization_id", identity.organizationId).eq("workspace_mode", "personal").maybeSingle();
  if (ownerError || !owner) throw Error("Execution access unavailable");
  const { data: refs, error: refError } = await db.from("agent_cron_provenance").select("runtime_id,profile,job_id")
    .eq("installation_id", installationId).eq("owner_user_id", identity.userId).eq("organization_id", identity.organizationId);
  if (refError || !Array.isArray(refs)) throw Error("Execution provenance unavailable");
  const sources: Array<{kind:"cron"|"kanban";profile:string;board:string;jobId?:string}> = [{kind:"cron",profile:installation.profile,board:"default"}];
  for (const ref of refs) {
    if (ref.runtime_id !== installation.runtime_id || !name.test(ref.profile) || !/^[0-9a-f]{6,64}$/.test(ref.job_id)) throw Error("Invalid execution provenance");
    if (ref.profile !== installation.profile) sources.push({kind:"cron",profile:ref.profile,board:"default",jobId:ref.job_id});
  }
  const boards = await getWorkerBoards(identity);
  for (const board of boards.boards.filter(b => b.runtimeIds.includes(installation.runtime_id))) sources.push({kind:"kanban",profile:installation.profile,board:board.slug});
  const hasRuntimeCatalog = boards.boards.some(board => board.runtimeIds.includes(installation.runtime_id));
  const history: ExecutionHistory = {runs:[],unavailable:boards.available && hasRuntimeCatalog?[]:["This Agent's task board catalog"]};
  await Promise.all(sources.map(async source => {
    const label = `${source.kind} · ${source.profile}${source.kind === "kanban" ? ` · ${source.board}` : ""}`;
    try {
      const token = process.env.HERMES_HUB_BRIDGE_TOKEN;
      if (!token) throw Error("Offline");
      const url = new URL(`${base}/v1/executions`);
      for (const [key,value] of Object.entries({runtime_id:installation.runtime_id,profile:source.profile,board:source.board,kind:source.kind,...(source.jobId?{job_id:source.jobId}:{})})) url.searchParams.set(key,value);
      const response = await fetch(url,{cache:"no-store",signal:AbortSignal.timeout(20_000),headers:{Authorization:`Bearer ${token}`}});
      const payload = await response.json();
      if (!response.ok || payload.runtimeId !== installation.runtime_id || payload.profile !== source.profile || payload.board !== source.board || payload.kind !== source.kind || payload.available !== true || !Array.isArray(payload.runs) || payload.runs.length > 50) throw Error("Unavailable");
      const timestamp = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? new Date(value*1000).toISOString() : typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
      const normalized:NativeExecution[] = payload.runs.map((row: Record<string,unknown>) => {
        if ((typeof row.id !== "string" && typeof row.id !== "number") || typeof row.status !== "string" || (source.kind === "kanban" && (row.profile !== source.profile || typeof row.task_id !== "string")) || (source.kind === "cron" && (typeof row.job_id !== "string" || (source.jobId && row.job_id !== source.jobId)))) throw Error("Mismatched run");
        return {id:String(row.id),...source,runtimeId:installation.runtime_id,jobId:source.kind==="cron"?String(row.job_id):undefined,taskId:source.kind==="kanban"?String(row.task_id):undefined,title:typeof row.title==="string"?row.title:undefined,status:row.status,startedAt:timestamp(row.started_at??row.claimed_at),finishedAt:timestamp(row.ended_at??row.finished_at),summary:typeof row.summary==="string"?row.summary:null,error:typeof row.error==="string"?row.error:null};
      });
      history.runs.push(...normalized);
    } catch { history.unavailable.push(label); }
  }));
  history.runs.sort((a,b)=>(b.startedAt??"").localeCompare(a.startedAt??""));
  return history;
}
