import "server-only";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { readRoutineOutput } from "@/lib/hermes/routine-output";
import { routineOutputContent } from "@/lib/hermes/routine-output-content";

export type ScheduledRun = {
  id: string;
  at: string | null;
  localTime?: string;
  body: string;
  kind: ReturnType<typeof routineOutputContent>["kind"];
  executionId: null;
  truncated: boolean;
};
export type ScheduledOutput = {
  runtimeId: string;
  jobId: string;
  jobName: string | null;
  profile: string;
  skill: string | null;
  runs: ScheduledRun[];
  error?: string | null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A retained native artifact binding, authorized by current installation RLS.
 * It intentionally survives job deletion and never guesses ownership by name. */
export async function loadScheduledOutput(identity: DashboardIdentity, installationId: string): Promise<ScheduledOutput[] | null> {
  if (!UUID.test(installationId)) throw new Error("Invalid result installation.");
  const supabase = await createClient();
  const { data, error } = await supabase.from("agent_cron_provenance")
    .select("installation_id,runtime_id,profile,job_id,job_name,skill")
    .eq("installation_id", installationId)
    .eq("owner_user_id", identity.userId)
    .eq("organization_id", identity.organizationId);
  if (error) throw new Error("Scheduled result provenance could not be loaded. Please retry.");
  if (!data || data.length === 0) return null;
  if (!Array.isArray(data)) throw new Error("Scheduled result provenance is invalid.");
  return Promise.all(data.map(async (data): Promise<ScheduledOutput> => {
    if (data.installation_id !== installationId || !UUID.test(data.runtime_id)
        || typeof data.profile !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(data.profile)
        || typeof data.job_id !== "string" || !/^[0-9a-f]{6,64}$/.test(data.job_id)
        || (data.job_name !== null && typeof data.job_name !== "string")
        || (data.skill !== null && typeof data.skill !== "string")) {
      throw new Error("Scheduled result provenance is invalid.");
    }
    const source = { runtimeId: data.runtime_id, jobId: data.job_id, jobName: data.job_name, profile: data.profile, skill: data.skill };
    try {
      const history = await readRoutineOutput(data.runtime_id, data.job_id, undefined, data.profile);
      // The reader pins directory descriptors, rejects symlinks, and bounds bytes.
      // Only five bodies are loaded for this small Agent result surface.
      const runs = await Promise.all(history.runs.slice(0, 5).map(async (run): Promise<ScheduledRun> => {
        const selected = history.selectedRun?.id === run.id ? history.selectedRun
          : (await readRoutineOutput(data.runtime_id, data.job_id, run.id, data.profile)).selectedRun;
        if (!selected || selected.id !== run.id) throw new Error("A scheduled result could not be read. Please retry.");
        const content = routineOutputContent(selected.body, selected.truncated);
        return { id: run.id, at: run.at, localTime: run.localTime, body: content.body, kind: content.kind, truncated: selected.truncated, executionId: null };
      }));
      return { ...source, runs };
    } catch {
      return { ...source, runs: [], error: "Saved output for this routine could not be read. Please retry." };
    }
  }));
}
