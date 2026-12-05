import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

const SLACK_ID = /^[A-Z0-9]{2,32}$/;

export type PersonalSlackState = {
  connected: boolean;
  displayName: string | null;
  /** The user's own private Saad channel (created on connect). */
  homeChannelId: string | null;
  homeChannelName: string | null;
  teamId: string | null;
  teamName: string | null;
  userId: string | null;
};

export class PersonalSlackError extends Error {
  constructor(message: string, public readonly code: string, public readonly status = 502) {
    super(message);
    this.name = "PersonalSlackError";
  }
}

export function personalSlackConfig() {
  const clientId = process.env.MY_SAAD_SLACK_CLIENT_ID?.trim();
  const clientSecret = process.env.MY_SAAD_SLACK_CLIENT_SECRET?.trim();
  const signingSecret = process.env.MY_SAAD_SLACK_SIGNING_SECRET?.trim();
  const botToken = process.env.MY_SAAD_SLACK_BOT_TOKEN?.trim();
  const teamId = process.env.MY_SAAD_SLACK_TEAM_ID?.trim() || null;
  return {
    botToken,
    clientId,
    clientSecret,
    // One Hermes Hub deployment == one Slack workspace, and MY_SAAD_SLACK_TEAM_ID
    // names it. It is deliberately NOT required for `configured` — requiring it
    // here would brick the OAuth connect flow on any deployment whose env
    // predates this var (an existing droplet). The pin instead gates webhook
    // *acceptance* (see warnIfSlackWorkspaceUnpinned + the per-route team_id
    // check) and is surfaced as a standing warning on the /system health card
    // when unset, so an unpinned deployment is loud, not bricked.
    configured: Boolean(clientId && clientSecret && signingSecret && botToken),
    signingSecret,
    teamId,
  };
}

let warnedUnpinnedWorkspace = false;

/**
 * Call once per accepted webhook request (after signature verification) on
 * any route that would otherwise accept traffic from any Slack workspace
 * that completes the signing handshake. Logs at most once per process boot —
 * loud enough to show up in `journalctl`/host logs without spamming them on
 * every DM.
 */
export function warnIfSlackWorkspaceUnpinned(config: { teamId: string | null }) {
  if (config.teamId || warnedUnpinnedWorkspace) return;
  warnedUnpinnedWorkspace = true;
  console.warn(
    "[personal-slack] MY_SAAD_SLACK_TEAM_ID is not set — this deployment accepts Slack " +
    "webhook traffic from ANY workspace that completes the signing handshake. Set " +
    "MY_SAAD_SLACK_TEAM_ID to pin this Hub to a single Slack workspace.",
  );
}

/** Warning text for the /system Slack relay card when the workspace pin is unset. */
export const UNPINNED_WORKSPACE_WARNING =
  "Single-workspace gate: NOT pinned (set MY_SAAD_SLACK_TEAM_ID)";

export async function getPersonalSlackState(
  identity: DashboardIdentity,
): Promise<PersonalSlackState> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("platform_identities")
    .select("provider_tenant_id,provider_user_id,metadata")
    .eq("organization_id", identity.organizationId)
    .eq("user_id", identity.userId)
    .eq("provider", "slack_personal")
    .maybeSingle();
  if (error) throw new PersonalSlackError("Slack connection status is unavailable.", "status_failed");
  const metadata = data?.metadata && typeof data.metadata === "object"
    ? data.metadata as Record<string, unknown>
    : {};
  return {
    connected: Boolean(data),
    displayName: typeof metadata.display_name === "string" ? metadata.display_name : null,
    homeChannelId: typeof metadata.home_channel_id === "string" ? metadata.home_channel_id : null,
    homeChannelName: typeof metadata.home_channel_name === "string" ? metadata.home_channel_name : null,
    teamId: data?.provider_tenant_id ? String(data.provider_tenant_id) : null,
    teamName: typeof metadata.team_name === "string" ? metadata.team_name : null,
    userId: data?.provider_user_id ? String(data.provider_user_id) : null,
  };
}

export async function assertPersonalRuntimeReady(identity: DashboardIdentity) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("runtime_workspace_access")
    .select("runtime_id")
    .eq("organization_id", identity.organizationId)
    .eq("workspace_mode", "personal")
    .eq("enabled", true)
    .maybeSingle();
  if (error || !data?.runtime_id) {
    throw new PersonalSlackError("Create My Saad before connecting Slack.", "runtime_not_ready", 409);
  }
  return String(data.runtime_id);
}

export async function savePersonalSlackIdentity(input: {
  displayName: string | null;
  identity: DashboardIdentity;
  slackTeamId: string;
  slackTeamName: string | null;
  slackUserId: string;
}) {
  if (!SLACK_ID.test(input.slackTeamId) || !SLACK_ID.test(input.slackUserId)) {
    throw new PersonalSlackError("Slack returned an invalid identity.", "invalid_identity", 400);
  }
  await assertPersonalRuntimeReady(input.identity);
  const admin = createAdminClient();
  const { error } = await admin.from("platform_identities").upsert({
    assurance_level: "slack_oidc",
    metadata: {
      display_name: input.displayName?.slice(0, 120) || null,
      team_name: input.slackTeamName?.slice(0, 120) || null,
      verified_at: new Date().toISOString(),
    },
    organization_id: input.identity.organizationId,
    provider: "slack_personal",
    provider_tenant_id: input.slackTeamId,
    provider_user_id: input.slackUserId,
    user_id: input.identity.userId,
  }, { onConflict: "user_id,provider" });
  if (error?.code === "23505") {
    throw new PersonalSlackError(
      "This Slack account is already linked to another Stack account.",
      "identity_in_use",
      409,
    );
  }
  if (error) throw new PersonalSlackError("Slack identity could not be saved.", "save_failed");
}

export async function disconnectPersonalSlack(identity: DashboardIdentity) {
  const supabase = await createClient();
  const { error } = await supabase
    .from("platform_identities")
    .delete()
    .eq("organization_id", identity.organizationId)
    .eq("user_id", identity.userId)
    .eq("provider", "slack_personal");
  if (error) throw new PersonalSlackError("Slack could not be disconnected.", "disconnect_failed");
}

// The first thing a person sees in Slack after clicking "Connect" — without
// it the connect flow ends on a dashboard redirect and Slack stays silent,
// which reads as "did that even work?". Sent as their agent (byline) when
// they've named it; the body greets with the same custom name so the sender
// and the message never disagree.
function personalSlackWelcomeMessage(displayName: string, homeChannelId?: string): string {
  return [
    `👋 Hey! I'm ${displayName} — connected and ready.`,
    homeChannelId
      ? `Your private channel is ready: <#${homeChannelId}>. @mention me there for new tasks — each new thread is a fresh session, so long conversations stay fast.`
      : "DM me short tasks. One DM thread is one session, so switch topics by opening a new thread in your private channel or using the dashboard's New Chat.",
    "Try me: ask for a summary of today's calendar, or just hand me a task.",
  ].join("\n");
}

/** Slack channel names: lowercase ASCII letters/digits, `-`/`_`, unique, ≥21 chars. */
export function slackHomeChannelName(displayName: string | null): string {
  const slug = (displayName ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "user";
  const suffix = randomUUID().replace(/[^0-9a-f]/g, "").slice(0, 6);
  return `saad-${slug}-${suffix}`.slice(0, 80);
}

function personalSlackHomeChannelMessage(displayName: string): string {
  return [
    `🎯 This is your private ${displayName} channel.`,
    "How to use it:",
    "• @mention me on a new message to start a task — each new thread is its own session.",
    "• Keep following up in the same thread; it stays one session until it resets.",
    "• New topic = new thread (or Dashboard → New Chat for long work).",
  ].join("\n");
}

/**
 * Create the user's own private channel (bot + user only), post the usage
 * guide, and record it on their Slack identity. Best-effort like the welcome
 * DM: a channel failure must never fail the OAuth callback — the DM still
 * lands and the dashboard still shows connected.
 */
export async function createPersonalSlackHomeChannel(
  identity: DashboardIdentity,
  slackUserId: string,
): Promise<{ channelId: string; channelName: string } | null> {
  const config = personalSlackConfig();
  if (!config.botToken) return null;
  const headers = {
    Authorization: `Bearer ${config.botToken}`,
    "Content-Type": "application/json",
  };
  try {
    const admin = createAdminClient();
    const { data: identityRow } = await admin
      .from("platform_identities")
      .select("id,metadata,provider_user_id")
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("provider", "slack_personal")
      .maybeSingle();
    const existingMetadata = identityRow?.metadata && typeof identityRow.metadata === "object"
      ? identityRow.metadata as Record<string, unknown>
      : {};
    // Backfill callers (e.g. the Connections button) pass an empty user id and
    // expect the caller's own stored Slack identity to be used.
    const resolvedUserId = slackUserId
      || (typeof identityRow?.provider_user_id === "string" ? identityRow.provider_user_id : "");
    if (!SLACK_ID.test(resolvedUserId)) return null;
    if (typeof existingMetadata.home_channel_id === "string" && existingMetadata.home_channel_id) {
      return {
        channelId: existingMetadata.home_channel_id,
        channelName: typeof existingMetadata.home_channel_name === "string"
          ? existingMetadata.home_channel_name
          : "",
      };
    }

    const { data: setup } = await admin
      .from("personal_agent_setups")
      .select("display_name")
      .eq("user_id", identity.userId)
      .maybeSingle();
    const byline = typeof setup?.display_name === "string" && setup.display_name.trim()
      ? setup.display_name.trim().slice(0, 80)
      : "My Saad";
    const name = slackHomeChannelName(byline);

    const created = await fetch("https://slack.com/api/conversations.create", {
      body: JSON.stringify({ is_private: true, name }),
      cache: "no-store",
      headers,
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });
    const createdPayload = await created.json() as { channel?: { id?: unknown }; error?: unknown; ok?: unknown };
    const channelId = createdPayload.ok === true ? createdPayload.channel?.id : null;
    if (typeof channelId !== "string" || !channelId) {
      console.error("slack_home_channel_create_failed", {
        code: typeof createdPayload.error === "string" ? createdPayload.error : "unknown",
      });
      return null;
    }

    await fetch("https://slack.com/api/conversations.invite", {
      body: JSON.stringify({ channel: channelId, users: resolvedUserId }),
      cache: "no-store",
      headers,
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });
    await fetch("https://slack.com/api/chat.postMessage", {
      body: JSON.stringify({
        channel: channelId,
        text: personalSlackHomeChannelMessage(byline),
        ...(byline ? { username: byline } : {}),
      }),
      cache: "no-store",
      headers,
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });

    await admin.from("platform_identities").update({
      metadata: {
        ...existingMetadata,
        home_channel_created_at: new Date().toISOString(),
        home_channel_id: channelId,
        home_channel_name: name,
      },
    }).eq("id", identityRow?.id);
    return { channelId, channelName: name };
  } catch (error) {
    console.error("slack_home_channel_failed", {
      code: error instanceof Error ? error.message.slice(0, 120) : "unknown",
    });
    return null;
  }
}

export async function sendPersonalSlackWelcome(
  identity: DashboardIdentity,
  slackUserId: string,
  homeChannelId?: string,
) {
  const config = personalSlackConfig();
  if (!config.botToken || !SLACK_ID.test(slackUserId)) return;
  const headers = {
    Authorization: `Bearer ${config.botToken}`,
    "Content-Type": "application/json",
  };
  try {
    const admin = createAdminClient();
    const { data: setup } = await admin
      .from("personal_agent_setups")
      .select("display_name")
      .eq("user_id", identity.userId)
      .maybeSingle();
    const byline = typeof setup?.display_name === "string" && setup.display_name.trim()
      ? setup.display_name.trim().slice(0, 80)
      : "My Saad";
    const opened = await fetch("https://slack.com/api/conversations.open", {
      body: JSON.stringify({ users: slackUserId }),
      cache: "no-store",
      headers,
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
    const conversation = await opened.json() as { channel?: { id?: unknown }; ok?: unknown };
    const channel = conversation.ok === true ? conversation.channel?.id : null;
    if (typeof channel !== "string" || !channel) return;
    await fetch("https://slack.com/api/chat.postMessage", {
      body: JSON.stringify({
        channel,
        text: personalSlackWelcomeMessage(byline, homeChannelId),
        ...(byline ? { username: byline } : {}),
      }),
      cache: "no-store",
      headers,
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // The identity is saved and the dashboard already shows "connected"; a
    // missed greeting must never fail the OAuth callback.
  }
}

// ── Delivery observability ──────────────────────────────────────────────────

export type PersonalSlackHealth = {
  totalDeliveries: number;
  sentLast24h: number;
  failedLast24h: number;
  /** Pending rows older than 10 minutes — the honest worker-down signal. */
  delayedPending: number;
  lastError: { code: string; at: string } | null;
  medianLatencySeconds: number | null;
};

type DeliveryRow = {
  status: string | null;
  error_code: string | null;
  created_at: string | null;
  delivered_at: string | null;
};

const DELAYED_PENDING_MS = 10 * 60_000;

/** Human copy for delivery error slugs; anything unmapped falls back generic. */
export const SLACK_DELIVERY_ERROR_COPY: Record<string, string> = {
  channel_not_found: "DM channel missing — try messaging My Saad once",
  ratelimited: "Slack rate limit",
  slack_delivery_failed: "temporary Slack error",
  slack_not_configured: "Slack app not configured on the worker",
};

/** Pure aggregation over the newest-first delivery rows, exported for reuse. */
export function summarizeSlackDeliveries(
  rows: DeliveryRow[],
  now: number = Date.now(),
): PersonalSlackHealth {
  const dayAgo = now - 24 * 60 * 60_000;
  let sentLast24h = 0;
  let failedLast24h = 0;
  let delayedPending = 0;
  let lastError: PersonalSlackHealth["lastError"] = null;
  const latencies: number[] = [];
  for (const row of rows) {
    const created = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
    if (row.status === "sent" && created >= dayAgo) sentLast24h += 1;
    if (row.status === "failed" && created >= dayAgo) failedLast24h += 1;
    if (row.status === "pending" && Number.isFinite(created) && now - created > DELAYED_PENDING_MS) {
      delayedPending += 1;
    }
    if (row.status === "failed" && row.error_code && !lastError) {
      // Rows arrive newest-first, so the first failure seen is the latest.
      lastError = { code: row.error_code, at: row.created_at ?? "" };
    }
    if (row.status === "sent" && row.delivered_at && Number.isFinite(created)) {
      const latency = (new Date(row.delivered_at).getTime() - created) / 1000;
      if (Number.isFinite(latency) && latency >= 0) latencies.push(latency);
    }
  }
  latencies.sort((a, b) => a - b);
  const medianLatencySeconds = latencies.length
    ? latencies[Math.floor((latencies.length - 1) / 2)]
    : null;
  return {
    delayedPending,
    failedLast24h,
    lastError,
    medianLatencySeconds,
    sentLast24h,
    totalDeliveries: rows.length,
  };
}

/**
 * Relay health for the signed-in owner, from personal_slack_deliveries — a
 * table with owner-select RLS that had zero readers until this. Best-effort:
 * a failed query returns null and the caller renders nothing rather than an
 * error card.
 */
export async function getPersonalSlackHealth(
  identity: DashboardIdentity,
): Promise<PersonalSlackHealth | null> {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_slack_deliveries")
      .select("status,error_code,created_at,delivered_at")
      .eq("user_id", identity.userId)
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) return null;
    return summarizeSlackDeliveries((data ?? []) as DeliveryRow[]);
  } catch {
    return null;
  }
}

export function slackConversationIds(teamId: string, userId: string, channelId: string) {
  const digest = createHash("sha256").update(`${teamId}:${userId}:${channelId}`).digest("hex");
  return {
    conversationId: randomUUID(),
    sessionId: `slack_personal_${digest.slice(0, 40)}`,
  };
}

/**
 * Permalinks into the original Slack thread for Slack-born conversations.
 *
 * Everything needed is owner-readable under RLS in personal_slack_deliveries;
 * the earliest delivery per conversation is the thread root (the worker
 * threads every reply on the first message's ts). Batch form so the sidebar
 * costs one query, not one per row. Best-effort: an empty map only means no
 * "Open in Slack" affordance.
 */
export async function slackThreadLinks(
  identity: DashboardIdentity,
  conversationIds: string[],
): Promise<Map<string, string>> {
  const links = new Map<string, string>();
  const wanted = conversationIds.filter((id) => /^[a-zA-Z0-9_-]{1,80}$/.test(id));
  if (wanted.length === 0) return links;
  try {
    const supabase = await createClient();
    const { data } = await supabase
      .from("personal_slack_deliveries")
      .select("slack_channel_id,slack_message_ts,slack_thread_ts,created_at,runtime_jobs!inner(conversation_id)")
      .eq("user_id", identity.userId)
      .in("runtime_jobs.conversation_id", wanted)
      .order("created_at", { ascending: true })
      .limit(400);
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const jobs = row.runtime_jobs as { conversation_id?: unknown } | null;
      const conversationId = typeof jobs?.conversation_id === "string" ? jobs.conversation_id : null;
      const channel = typeof row.slack_channel_id === "string" ? row.slack_channel_id : null;
      const ts = typeof row.slack_message_ts === "string" ? row.slack_message_ts : null;
      if (!conversationId || !channel || !ts || links.has(conversationId)) continue;
      const thread = typeof row.slack_thread_ts === "string" && row.slack_thread_ts ? row.slack_thread_ts : ts;
      links.set(
        conversationId,
        `https://slack.com/archives/${channel}/p${ts.replace(".", "")}?thread_ts=${thread}&cid=${channel}`,
      );
    }
  } catch {
    // Links are an affordance, not data integrity — fall back to no links.
  }
  return links;
}
