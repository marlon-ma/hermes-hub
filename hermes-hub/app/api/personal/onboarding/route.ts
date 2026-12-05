import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { personalAgentName, readPersonalAgentSetup } from "@/lib/hermes/personal-agent";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

export type OnboardingStatus = {
  displayName: string;
  memoryImported: boolean;
  setupDone: boolean;
  slackConnected: boolean;
  toolsConnected: boolean;
};

/**
 * GET /api/personal/onboarding — completion state for the post-setup
 * checklist (link tools · import memory · connect Slack).
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const [setup, health, importJobs, slack] = await Promise.all([
      readPersonalAgentSetup(supabase, identity.userId),
      supabase
        .from("personal_connection_health")
        .select("id", { count: "exact", head: true })
        .eq("user_id", identity.userId)
        .limit(1),
      supabase
        .from("personal_import_jobs")
        .select("id", { count: "exact", head: true })
        .eq("user_id", identity.userId)
        .eq("status", "done")
        .limit(1),
      supabase
        .from("platform_identities")
        .select("id")
        .eq("user_id", identity.userId)
        .eq("provider", "slack_personal")
        .maybeSingle(),
    ]);

    return NextResponse.json({
      onboarding: {
        displayName: personalAgentName(setup),
        memoryImported: (importJobs.count ?? 0) > 0,
        setupDone: setup !== null,
        slackConnected: Boolean(slack.data),
        toolsConnected: (health.count ?? 0) > 0,
      } satisfies OnboardingStatus,
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Onboarding status could not be loaded." }, { status: 502 });
  }
}
