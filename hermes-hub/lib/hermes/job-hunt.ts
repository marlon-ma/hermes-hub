import "server-only";

import os from "node:os";
import path from "node:path";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { previewJobHunt } from "@/lib/hermes/preview-fixtures";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

/**
 * Job Hunt — the autonomous application pipeline's Hub half.
 *
 * Personal trust domain (CLAUDE.md): every row is scoped by RLS to the owner
 * and pinned to their personal runtime. The Hub is the control plane and the
 * ledger reader; the six stages themselves run in the owner's container,
 * driven by the Runtime Worker (runtime-worker/job_hunt_job.py). Nothing here
 * calls a model or sends anything — same division as /api/hermes/chat.
 */

// Re-exported so server callers have one import for the whole feature; the
// named import is what puts the mappers in this module's own scope.
export * from "@/lib/hermes/job-hunt-types";
import {
  APPLICATION_COLUMNS,
  POSTING_COLUMNS,
  PROFILE_COLUMNS,
  RUN_COLUMNS,
  SOURCE_COLUMNS,
  toApplication,
  toEvent,
  toProfile,
  toRun,
  toSource,
  type JobHuntData,
} from "@/lib/hermes/job-hunt-types";

const APPLICATION_LIMIT = 300;
const EVENT_LIMIT = 200;
const RUN_LIMIT = 20;

/**
 * Everything the Job Hunt tab renders, in one round trip. Never throws: an
 * unreachable Supabase or a person who has not set the feature up yet is an
 * empty board with a message, not a 500 on a nav click.
 */
export async function getJobHuntData(identity: DashboardIdentity): Promise<JobHuntData> {
  if (previewMode) return previewJobHunt();
  if (!hasSupabaseConfig) {
    return {
      applications: [], available: false, events: [], profile: null, runs: [], sources: [],
      message: "Job Hunt needs Supabase configured.",
    };
  }
  try {
    const supabase = await createClient();
    const [profileResult, sourceResult, applicationResult, eventResult, runResult] =
      await Promise.all([
        supabase.from("job_hunt_profiles").select(PROFILE_COLUMNS)
          .eq("user_id", identity.userId).maybeSingle(),
        supabase.from("job_hunt_sources").select(SOURCE_COLUMNS)
          .eq("user_id", identity.userId).order("company_name", { nullsFirst: false }),
        supabase.from("job_hunt_applications")
          .select(`${APPLICATION_COLUMNS},job_hunt_postings(${POSTING_COLUMNS})`)
          .eq("user_id", identity.userId)
          .order("updated_at", { ascending: false })
          .limit(APPLICATION_LIMIT),
        supabase.from("job_hunt_events").select("id,application_id,kind,summary,detail,created_at")
          .eq("user_id", identity.userId)
          .order("created_at", { ascending: false })
          .limit(EVENT_LIMIT),
        supabase.from("job_hunt_runs").select(RUN_COLUMNS)
          .eq("user_id", identity.userId)
          .order("created_at", { ascending: false })
          .limit(RUN_LIMIT),
      ]);
    return {
      applications: (applicationResult.data ?? []).map((row) =>
        toApplication(row as unknown as Record<string, unknown>)),
      available: true,
      events: (eventResult.data ?? []).map((row) =>
        toEvent(row as unknown as Record<string, unknown>)),
      profile: profileResult.data
        ? toProfile(profileResult.data as unknown as Record<string, unknown>)
        : null,
      runs: (runResult.data ?? []).map((row) => toRun(row as unknown as Record<string, unknown>)),
      sources: (sourceResult.data ?? []).map((row) =>
        toSource(row as unknown as Record<string, unknown>)),
    };
  } catch {
    return {
      applications: [], available: false, events: [], profile: null, runs: [], sources: [],
      message: "Job Hunt could not be loaded.",
    };
  }
}

/**
 * Host directory where an uploaded resume waits for the Runtime Worker to copy
 * it into the personal container and convert it to markdown. The worker reads
 * the same base via HERMES_JOB_HUNT_UPLOAD_DIR, so the two must agree in
 * deployment — same arrangement as the Know Yourself import staging root.
 */
export function jobHuntStagingRoot(): string {
  const configured = process.env.HERMES_JOB_HUNT_UPLOAD_DIR;
  if (configured && configured.trim()) return configured.trim();
  if (process.env.NODE_ENV === "production") return "/home/hermes/runtimes/job-hunt";
  return path.join(os.tmpdir(), "hermes-job-hunt");
}
