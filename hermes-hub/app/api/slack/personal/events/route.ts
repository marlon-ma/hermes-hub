import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { personalSlackConfig, warnIfSlackWorkspaceUnpinned } from "@/lib/hermes/personal-slack";
import { publishPersonalHome } from "@/lib/hermes/slack-home";
import { createAdminClient } from "@/lib/supabase/admin";

const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const SLACK_FILE_ID = /^F[A-Z0-9]{6,32}$/;
// What the worker can actually feed the runtime today is images (mirroring
// dashboard chat); PDFs are accepted here so the worker can say so honestly
// instead of the message silently dropping.
const SLACK_FILE_MIMES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf",
]);
const MAX_SLACK_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SLACK_FILES = 4;
const DM_CHANNEL_ID = /^D[A-Z0-9]{1,31}$/;
// C = public channel, G = private channel / group. Modern private channels
// arrive as channel_type "channel" with is_private — the same message.channels
// event as public channels. Every channel answers the *linked owner's* bare
// messages in-thread; unlinked users are dropped by the enqueue RPC.
const SHARED_CHANNEL_ID = /^[CG][A-Z0-9]{1,31}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{2,80}$/;
const MESSAGE_TS = /^[0-9]{1,20}\.[0-9]{1,20}$/;
const LEADING_MENTION = /^\s*<@[A-Z0-9]+(?:\|[^>]*)?>\s*/;

// Someone @mentioned My Saad but has no linked agent behind it (or theirs is
// still provisioning). Only they see this; the channel stays clean.
const NOT_LINKED_PROMPT =
  "You don't have a Saad linked yet, so I can't help here — open the Hub's Connections page, click “Connect Slack”, then @mention me again.";

async function whisperConnectHint(channel: string, user: string) {
  const token = process.env.MY_SAAD_SLACK_BOT_TOKEN?.trim();
  if (!token) return;
  try {
    await fetch("https://slack.com/api/chat.postEphemeral", {
      body: JSON.stringify({ channel, text: NOT_LINKED_PROMPT, user }),
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Best-effort, exactly like acknowledgeReceipt: never delay the webhook.
  }
}

// The first sub-minute signal a Slack user gets that their DM was received:
// the worker later swaps this 👀 for ⏳ when it starts the turn (posting a
// placeholder reply it edits into the answer) and finally for ✅/⚠️ on
// delivery. Bounded and swallowed so it can never delay or fail the webhook,
// which Slack expects answered within 3 seconds.
async function acknowledgeReceipt(channel: string, timestamp: string) {
  const token = process.env.MY_SAAD_SLACK_BOT_TOKEN?.trim();
  if (!token) return;
  try {
    await fetch("https://slack.com/api/reactions.add", {
      body: JSON.stringify({ channel, name: "eyes", timestamp }),
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // A missing ack is invisible; a thrown one would break the webhook. Swallow.
  }
}

function authenticSlackRequest(request: NextRequest, rawBody: string, signingSecret: string) {
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (!timestamp || !signature || !/^v0=[a-f0-9]{64}$/.test(signature)) return false;
  const timestampNumber = Number(timestamp);
  if (!Number.isFinite(timestampNumber) || Math.abs(Date.now() / 1000 - timestampNumber) > 300) return false;
  const expected = `v0=${createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex")}`;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const config = personalSlackConfig();
  if (!config.signingSecret || !authenticSlackRequest(request, rawBody, config.signingSecret)) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }
  warnIfSlackWorkspaceUnpinned(config);

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }
  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    return NextResponse.json({ challenge: payload.challenge });
  }

  const event = payload.event && typeof payload.event === "object"
    ? payload.event as Record<string, unknown>
    : null;
  const teamId = payload.team_id;
  const eventId = payload.event_id;

  // The Home tab renders on demand: resolve the viewer, publish their view.
  // Awaited but internally bounded (2.5s) so the webhook stays inside Slack's
  // 3-second budget; failures leave the tab blank, never a non-200.
  if (
    payload.type === "event_callback" && event?.type === "app_home_opened"
    && event.tab === "home"
    && typeof event.user === "string" && typeof teamId === "string"
  ) {
    await publishPersonalHome(teamId, event.user);
    return NextResponse.json({ ok: true });
  }

  // Four ingress shapes route to a personal agent: a DM (message.im), a
  // shared-channel @mention (app_mention), and any linked user's message in a
  // public or private channel (message.channels / message.groups). Channel
  // messages reply in a thread under the message without requiring a mention,
  // so the owner just types in the channel. All route to the *speaker's* own
  // runtime — the app is a shared carrier, never one person's bot.
  const isDm = event?.type === "message" && event.channel_type === "im";
  const isMention = event?.type === "app_mention";
  const isChannel = event?.type === "message" && event.channel_type === "channel";
  const isGroup = event?.type === "message" && event.channel_type === "group";
  // A DM whose only content is a file arrives as subtype file_share with an
  // empty text — the one subtype allowed through. Everything else keeps the
  // "no subtypes" rule (edits, joins, bot echoes).
  const isFileShare = isDm === true && event?.subtype === "file_share"
    && Array.isArray(event?.files) && (event.files as unknown[]).length > 0;
  const rawText = typeof event?.text === "string" ? event.text : "";
  // Temporary diagnostics for channel-message routing (remove after the
  // no-mention thread flow is confirmed end to end).
  if (event?.type === "message" && typeof event.channel_type === "string") {
    const accepted = isDm || isMention || isChannel || isGroup;
    console.log(
      `[slack-events] message type=${event.channel_type} channel=${event.channel} ` +
      `user=${typeof event.user === "string" ? event.user.slice(0, 10) : "?"} ` +
      `bot=${Boolean(event.bot_id)} subtype=${event.subtype ?? "-"} ` +
      `thread=${event.thread_ts ?? "-"} accepted=${accepted}`,
    );
  }
  if (
    payload.type !== "event_callback" || !event || (!isDm && !isMention && !isChannel && !isGroup) ||
    (!rawText.trim() && !isFileShare) ||
    typeof event.user !== "string" || typeof event.channel !== "string" ||
    typeof event.ts !== "string" || typeof teamId !== "string" || typeof eventId !== "string" ||
    event.bot_id || (event.subtype && !isFileShare)
  ) {
    return NextResponse.json({ ok: true, ignored: true });
  }
  const channelShape = isDm ? DM_CHANNEL_ID : SHARED_CHANNEL_ID;
  if (
    !SLACK_ID.test(teamId) || !SLACK_ID.test(event.user) || !channelShape.test(event.channel) ||
    !EVENT_ID.test(eventId) || !MESSAGE_TS.test(event.ts) ||
    (event.thread_ts !== undefined && (typeof event.thread_ts !== "string" || !MESSAGE_TS.test(event.thread_ts))) ||
    rawText.length > 20_000 || (config.teamId && config.teamId !== teamId)
  ) {
    return NextResponse.json({ ok: true, ignored: true });
  }
  // "@My Saad do X" should read "do X" to the agent. A bare "@My Saad" keeps
  // the mention token so the agent still receives a non-empty greeting turn.
  // An image-only DM gets a text stand-in so the RPC's 1-char floor holds.
  const stripped = rawText.replace(LEADING_MENTION, "").trim();
  const text = ((isMention || isChannel || isGroup) && stripped ? stripped : rawText.trim()) || "(sent a file)";

  // File refs ride as ids + mimetype + name only. The worker fetches bytes
  // with its own token; url_private never leaves Slack's response (it embeds
  // workspace access). Oversized or foreign-typed files are dropped here.
  const files = isFileShare
    ? (event.files as unknown[])
      .slice(0, MAX_SLACK_FILES)
      .flatMap((raw) => {
        const file = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
        const id = typeof file?.id === "string" ? file.id : "";
        const mimetype = typeof file?.mimetype === "string" ? file.mimetype : "";
        const size = typeof file?.size === "number" ? file.size : 0;
        if (!SLACK_FILE_ID.test(id) || !SLACK_FILE_MIMES.has(mimetype)) return [];
        if (size > MAX_SLACK_FILE_BYTES) return [];
        return [{
          id,
          mimetype,
          name: typeof file?.name === "string" ? file.name.slice(0, 200) : "attachment",
        }];
      })
    : [];
  if (isFileShare && files.length === 0 && !rawText.trim()) {
    // Nothing usable survived validation and there is no text to act on:
    // enqueueing "(sent a file)" alone would start a confusing turn.
    return NextResponse.json({ ok: true, ignored: true });
  }

  try {
    const admin = createAdminClient();
    const { data, error } = await admin.rpc("enqueue_personal_slack_event", {
      target_channel_id: event.channel,
      target_event_id: eventId,
      target_files: files.length > 0 ? files : null,
      target_message: text,
      target_message_ts: event.ts,
      target_team_id: teamId,
      target_thread_ts: typeof event.thread_ts === "string" ? event.thread_ts : null,
      target_user_id: event.user,
    });
    if (error) return NextResponse.json({ error: "queue_failed" }, { status: 503 });
    // The RPC returns a job id only when it actually enqueued — null for an
    // unlinked user, a not-ready runtime, or a deduped retry. React just once,
    // for a real enqueue, so a Slack retry can't double-react. A channel
    // mention that didn't enqueue gets a private nudge — but only after
    // confirming the speaker really has no linked identity, because a deduped
    // Slack retry also returns null and must not tell a linked person to link.
    if (data) {
      await acknowledgeReceipt(event.channel, event.ts);
    } else if (isMention) {
      const { data: identity } = await admin
        .from("platform_identities")
        .select("user_id")
        .eq("provider", "slack_personal")
        .eq("provider_tenant_id", teamId)
        .eq("provider_user_id", event.user)
        .maybeSingle();
      if (!identity) await whisperConnectHint(event.channel, event.user);
    }
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "queue_unavailable" }, { status: 503 });
  }
}
