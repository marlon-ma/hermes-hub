import { NextResponse, type NextRequest } from "next/server";
import { hubBase } from "@/lib/hermes/hub-base";
import {
  personalSlackConfig,
  summarizeSlackDeliveries,
  warnIfSlackWorkspaceUnpinned,
} from "@/lib/hermes/personal-slack";
import { authenticSlackRequest } from "@/lib/hermes/slack-signature";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const SLACK_ID = /^[A-Z0-9]{2,32}$/;

// Slash traffic must never enter the agent conversation or create
// runtime_jobs: every answer here is ephemeral, even in channels. Requires
// the `commands` scope + a /saad slash command in the manifest (manual step —
// see the deployment wiring notes; scope additions force a reinstall).

function ephemeral(text: string) {
  return NextResponse.json({ response_type: "ephemeral", text });
}

const USAGE = "Try `/saad new`, `/saad status`, or `/saad hub`.";
const NOT_LINKED =
  "You don't have a Saad linked yet — open the Hub's Connections page, click “Connect Slack”, then try again.";
const NEW_THREAD_GUIDE =
  "Just send a new top-level message — every top-level DM already starts a fresh thread and a clean session. Reply inside a thread to continue it.";

export async function POST(request: NextRequest) {
  // Slash commands arrive form-encoded; the signature covers the raw body.
  const rawBody = await request.text();
  const config = personalSlackConfig();
  if (!config.signingSecret || !authenticSlackRequest(request.headers, rawBody, config.signingSecret)) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }
  warnIfSlackWorkspaceUnpinned(config);
  const form = new URLSearchParams(rawBody);
  const teamId = form.get("team_id") ?? "";
  const slackUserId = form.get("user_id") ?? "";
  const text = (form.get("text") ?? "").trim().toLowerCase();
  if (!SLACK_ID.test(teamId) || !SLACK_ID.test(slackUserId)) {
    return ephemeral(USAGE);
  }
  if (config.teamId && teamId !== config.teamId) {
    // Single-workspace gate: a foreign workspace gets honest copy, not silence.
    return ephemeral("This Saad serves a different Slack workspace.");
  }

  if (text === "new") return ephemeral(NEW_THREAD_GUIDE);
  if (text === "" || text === "hub") {
    const base = hubBase();
    return ephemeral(base ? `Open your workspace: ${base}/home?workspace=personal` : "Open your workspace in the Hub.");
  }
  if (text !== "status") return ephemeral(USAGE);

  // status: everything below is read with the admin client pinned to the
  // signature-verified Slack user's linked identity — the only principal here.
  try {
    const admin = createAdminClient();
    const { data: identity } = await admin
      .from("platform_identities")
      .select("user_id,organization_id")
      .eq("provider", "slack_personal")
      .eq("provider_tenant_id", teamId)
      .eq("provider_user_id", slackUserId)
      .maybeSingle();
    if (!identity) return ephemeral(NOT_LINKED);

    const [runtime, deliveries, agents] = await Promise.all([
      admin
        .from("runtime_workspace_access")
        .select("runtime_id")
        .eq("organization_id", identity.organization_id)
        .eq("user_id", identity.user_id)
        .eq("workspace_mode", "personal")
        .eq("enabled", true)
        .maybeSingle(),
      admin
        .from("personal_slack_deliveries")
        .select("status,error_code,created_at,delivered_at")
        .eq("user_id", identity.user_id)
        .order("created_at", { ascending: false })
        .limit(50),
      admin
        .from("agent_installations")
        .select("id", { count: "exact", head: true })
        .eq("owner_user_id", identity.user_id)
        .neq("status", "archived"),
    ]);
    const health = summarizeSlackDeliveries(deliveries.data ?? []);
    const runtimeState = runtime.data?.runtime_id ? "ready" : "not ready";
    const agentCount = agents.count ?? 0;
    return ephemeral(
      `Runtime: ${runtimeState} • Relay: ${health.sentLast24h} delivered / ${health.failedLast24h} failed today • ` +
      `${agentCount} agent${agentCount === 1 ? "" : "s"} installed`,
    );
  } catch {
    return ephemeral("Status is unavailable right now — try the Hub.");
  }
}
