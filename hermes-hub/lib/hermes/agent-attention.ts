import "server-only";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  agentActivity,
  attentionChip,
  type AgentActivity,
  type AgentAttentionChip,
} from "@/lib/hermes/agent-attention-core";
import { getAgentTaskBoard, tasksForAssignee } from "@/lib/hermes/kanban";
import { type ScheduleRoutine, verifySchedule } from "@/lib/hermes/schedule-verification";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

export { agentActivity, attentionChip, type AgentActivity, type AgentAttentionChip };

/**
 * "Which of my agents needs me?" — the rollup behind the grid chips and the
 * nav badge.
 *
 * The signal an agent product must never bury: a task blocked on its owner, a
 * run that keeps failing (failure_limit is 2 on the live runtime, so one strike
 * is already worth a chip), and a schedule that cannot deliver. Healthy agents
 * produce silence — false positives are the thing this is tuned against, which
 * is why dependency-blocked tasks are excluded (needsAttention) and schedule
 * checks only fire on mirrored evidence, never on absence of a sync.
 *
 * The same task list also yields each agent's last activity, so the grid can
 * say what an agent finished last without a second board read.
 */

export type AgentAttentionMap = {
  /** agent_definition_id → chip, only for agents that need something. */
  byAgent: Record<string, AgentAttentionChip>;
  /** agent_definition_id → last completion + open count, for every agent
   *  whose manifest names a runtime slug (absent means "no board yet"). */
  activity: Record<string, AgentActivity>;
  count: number;
};

const EMPTY: AgentAttentionMap = { activity: {}, byAgent: {}, count: 0 };

type InstallationRow = { agent_definition_id: string; agent_version_id: string };
type VersionRow = { id: string; manifest: unknown };

function manifestOf(value: unknown): { slug: string | null; cron: { expression: string; timezone: string } | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { slug: null, cron: null };
  const manifest = value as { slug?: unknown; skill_path?: unknown; cron?: { expression?: unknown; timezone?: unknown } | null };
  const slug = typeof manifest.slug === "string" && manifest.slug
    ? manifest.slug
    : typeof manifest.skill_path === "string"
      ? manifest.skill_path.split("/").filter(Boolean).at(-2) ?? null
      : null;
  const cron = manifest.cron && typeof manifest.cron.expression === "string" && manifest.cron.expression
    ? {
      expression: manifest.cron.expression,
      timezone: typeof manifest.cron.timezone === "string" && manifest.cron.timezone ? manifest.cron.timezone : "UTC",
    }
    : null;
  return { slug, cron };
}

/**
 * Never throws — attention is supporting information, and a broken rollup must
 * not take the agents page (or the nav) down.
 */
export async function getAgentAttention(identity: DashboardIdentity): Promise<AgentAttentionMap> {
  if (!hasSupabaseConfig) return EMPTY;
  try {
    const supabase = await createClient();
    const [board, routinesResult, installationsResult] = await Promise.all([
      getAgentTaskBoard(identity),
      supabase
        .from("runtime_agent_routines")
        .select("routine_id,name,schedule_kind,schedule_display,enabled,delivery_target,next_run_at,last_run_at,last_run_ok,synced_at")
        .eq("user_id", identity.userId),
      supabase
        .from("agent_installations")
        .select("agent_definition_id,agent_version_id")
        .eq("organization_id", identity.organizationId)
        .eq("owner_user_id", identity.userId),
    ]);

    const installations = (installationsResult.data ?? []) as InstallationRow[];
    if (installations.length === 0) return EMPTY;
    const { data: versionData } = await supabase
      .from("agent_versions")
      .select("id,manifest")
      .in("id", installations.map((row) => row.agent_version_id));
    const versions = new Map(((versionData ?? []) as VersionRow[]).map((row) => [row.id, row.manifest]));

    const routineRows = (routinesResult.data ?? []) as ScheduleRoutine[];
    const routines = routineRows.length > 0 ? routineRows : null;

    const byAgent: Record<string, AgentAttentionChip> = {};
    const activity: Record<string, AgentActivity> = {};
    for (const installation of installations) {
      const { slug, cron } = manifestOf(versions.get(installation.agent_version_id));
      if (!slug) continue;
      const tasks = tasksForAssignee(board, slug);
      activity[installation.agent_definition_id] = agentActivity(tasks);
      // Only mirrored evidence counts as a schedule issue: a runtime whose
      // scheduler holds jobs but none for this agent, or a job that delivers
      // to "origin" (always fails). A never-synced mirror stays silent.
      let scheduleIssue = false;
      if (cron && routines) {
        const verification = verifySchedule(cron, routines, slug);
        scheduleIssue = verification.state === "missing" || verification.state === "delivery_misconfigured";
      }
      const chip = attentionChip(tasks, scheduleIssue);
      if (chip) byAgent[installation.agent_definition_id] = chip;
    }
    return { activity, byAgent, count: Object.keys(byAgent).length };
  } catch {
    return EMPTY;
  }
}
