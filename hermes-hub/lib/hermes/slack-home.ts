import "server-only";
import { hubBase } from "@/lib/hermes/hub-base";
import { personalSlackConfig, summarizeSlackDeliveries } from "@/lib/hermes/personal-slack";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * The App Home tab: the free always-there status page inside Slack. Published
 * on every app_home_opened event, never on a push cadence — at pilot scale the
 * tab is fresh enough the moment it is opened.
 *
 * Security model: this is called from the signature-verified events webhook.
 * The Slack user id is the ONLY principal; every read below is pinned to the
 * identity it resolves to, and an unresolved identity gets the unlinked view.
 * Requires `app_home_opened` in the manifest's bot event subscriptions
 * (manual step; no new scope and no reinstall).
 */

const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const PUBLISH_TIMEOUT_MS = 2500;

type Block = Record<string, unknown>;

function header(text: string): Block {
  return { text: { emoji: true, text: text.slice(0, 150), type: "plain_text" }, type: "header" };
}

function section(mrkdwn: string): Block {
  return { text: { text: mrkdwn.slice(0, 3000), type: "mrkdwn" }, type: "section" };
}

function context(mrkdwn: string): Block {
  return { elements: [{ text: mrkdwn.slice(0, 255), type: "mrkdwn" }], type: "context" };
}

/**
 * A URL button pointing at `${hubBase()}${path}` — or null when hubBase() is
 * unset, since a Slack url button needs an absolute https URL and a relative
 * path would either be rejected or silently mislink. Callers filter nulls.
 */
function urlButton(label: string, path: string): Block | null {
  const base = hubBase();
  if (!base) return null;
  // URL buttons need no interactivity endpoint — clicks go straight to the Hub.
  return {
    elements: [{
      text: { emoji: true, text: label.slice(0, 75), type: "plain_text" },
      type: "button",
      url: `${base}${path}`,
    }],
    type: "actions",
  };
}

function isBlock(block: Block | null): block is Block {
  return block !== null;
}

function pushButton(blocks: Block[], label: string, path: string): void {
  const button = urlButton(label, path);
  if (button) blocks.push(button);
}

function unlinkedView(): Block[] {
  return [
    header("My Saad"),
    section("Not linked yet."),
    context("Connect your Slack account to your Saad in the Hub, then reopen this tab."),
    urlButton("Connect in the Hub", "/connections"),
  ].filter(isBlock);
}

async function linkedView(userId: string, organizationId: string): Promise<Block[]> {
  const admin = createAdminClient();
  const [setup, runtimeAccess, deliveries, installations, runtimes] = await Promise.all([
    admin.from("personal_agent_setups").select("display_name").eq("user_id", userId).maybeSingle(),
    admin
      .from("runtime_workspace_access")
      .select("runtime_id")
      .eq("organization_id", organizationId)
      .eq("user_id", userId)
      .eq("workspace_mode", "personal")
      .eq("enabled", true)
      .maybeSingle(),
    admin
      .from("personal_slack_deliveries")
      .select("status,error_code,created_at,delivered_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(50),
    admin
      .from("agent_installations")
      .select("display_name,status,updated_at")
      .eq("owner_user_id", userId)
      .neq("status", "archived")
      .order("updated_at", { ascending: false })
      .limit(6),
    admin
      .from("runtime_instances")
      .select("id")
      .eq("user_id", userId)
      .eq("workspace_mode", "personal"),
  ]);

  const runtimeIds = (runtimes.data ?? []).map((row) => String(row.id));
  const tasks = runtimeIds.length
    ? await admin
      .from("runtime_agent_tasks")
      .select("title,status")
      .in("runtime_id", runtimeIds)
      .neq("status", "archived")
      .order("synced_at", { ascending: false })
      .limit(100)
    : { data: [] as Array<{ title: string; status: string }> };

  const health = summarizeSlackDeliveries(deliveries.data ?? []);
  const relay = health.failedLast24h > 0 || health.delayedPending > 0 ? "degraded" : "healthy";
  const runtimeState = runtimeAccess.data?.runtime_id ? "ready" : "not ready";
  const displayName = typeof setup.data?.display_name === "string" && setup.data.display_name.trim()
    ? setup.data.display_name.trim().slice(0, 80)
    : "My Saad";

  const taskRows = tasks.data ?? [];
  const running = taskRows.filter((row) => row.status === "running").length;
  const blocked = taskRows.filter((row) => row.status === "blocked").slice(0, 5);

  const blocks: Block[] = [
    header(displayName),
    context(`Runtime: ${runtimeState} • Slack relay: ${relay} • ${health.sentLast24h} replies delivered today`),
    { type: "divider" },
  ];

  const agents = installations.data ?? [];
  blocks.push(section("*Agents*"));
  if (agents.length === 0) {
    blocks.push(section("No agents yet — build one in the Hub."));
    pushButton(blocks, "Create an agent", "/agents/new");
  } else {
    for (const agent of agents.slice(0, 5)) {
      const status = agent.status === "active"
        ? running > 0 ? "running" : "idle"
        : String(agent.status);
      blocks.push(section(`*${String(agent.display_name).slice(0, 70)}* — ${status}`));
    }
    pushButton(blocks, "View all", "/agents");
  }

  if (blocked.length > 0) {
    blocks.push({ type: "divider" });
    blocks.push(section("*Waiting on you*"));
    blocks.push(section(blocked.map((row) => `• ${String(row.title).slice(0, 120)}`).join("\n")));
    pushButton(blocks, "Review", "/tasks");
  }

  blocks.push({ type: "divider" });
  blocks.push(context("DM me any task — each top-level message starts its own thread."));
  // views.publish caps at 100 blocks; every list above is already capped far
  // below that, but keep the hard slice as the invariant.
  return blocks.slice(0, 50);
}

export async function publishPersonalHome(teamId: string, slackUserId: string): Promise<void> {
  const config = personalSlackConfig();
  if (!config.botToken || !SLACK_ID.test(teamId) || !SLACK_ID.test(slackUserId)) return;
  if (config.teamId && config.teamId !== teamId) return;
  try {
    const admin = createAdminClient();
    const { data: identity } = await admin
      .from("platform_identities")
      .select("user_id,organization_id")
      .eq("provider", "slack_personal")
      .eq("provider_tenant_id", teamId)
      .eq("provider_user_id", slackUserId)
      .maybeSingle();
    const blocks = identity
      ? await linkedView(String(identity.user_id), String(identity.organization_id))
      : unlinkedView();
    await fetch("https://slack.com/api/views.publish", {
      body: JSON.stringify({
        user_id: slackUserId,
        view: { blocks, type: "home" },
      }),
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${config.botToken}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });
  } catch {
    // A blank Home tab is a cosmetic miss; the webhook must stay fast and 200.
  }
}
