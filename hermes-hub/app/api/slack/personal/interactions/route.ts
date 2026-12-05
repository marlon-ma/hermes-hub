import { NextResponse, type NextRequest } from "next/server";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { personalSlackConfig, warnIfSlackWorkspaceUnpinned } from "@/lib/hermes/personal-slack";
import { authenticSlackRequest } from "@/lib/hermes/slack-signature";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLACK_ID = /^[A-Z0-9]{2,32}$/;

// Decision authority comes ONLY from the signature-verified Slack user id and
// its platform_identities link (created by the identity-only OAuth) to the
// approval row's OWNER. A forwarded card actioned by someone else resolves to
// a different user_id and matches zero rows. The service-role client is
// required because there is no browser session here — every query it runs is
// pinned to the resolved user id.
async function decide(
  teamId: string,
  slackUserId: string,
  approvalId: string,
  decision: "approved" | "denied",
): Promise<"done" | "not_linked" | "not_actionable"> {
  const admin = createAdminClient();
  const { data: identity } = await admin
    .from("platform_identities")
    .select("user_id,organization_id")
    .eq("provider", "slack_personal")
    .eq("provider_tenant_id", teamId)
    .eq("provider_user_id", slackUserId)
    .maybeSingle();
  if (!identity) return "not_linked";

  // Same guarded update as the Hub's approvals route: pending, unexpired, and
  // owner-matched. Zero rows means expired / already handled / not yours.
  const { data: updated } = await admin
    .from("approvals")
    .update({ status: decision, resolved_at: new Date().toISOString() })
    .eq("id", approvalId)
    .eq("organization_id", identity.organization_id)
    .eq("user_id", identity.user_id)
    .eq("status", "pending")
    .gt("expires_at", new Date().toISOString())
    .select("id")
    .maybeSingle();
  if (!updated) return "not_actionable";
  void recordAuditEvent({
    actorId: identity.user_id,
    actorType: "user",
    eventType: `approval.${decision}`,
    metadata: { resolver: "slack" },
    objectId: approvalId,
    objectType: "approval",
    organizationId: identity.organization_id,
    subjectUserId: identity.user_id,
  });
  return "done";
}

// Replace the card in place (buttons removed) so a double-tap has nothing to
// press. response_url accepts this without needing channel/ts or extra scopes.
async function replaceCard(responseUrl: string, text: string) {
  try {
    await fetch(responseUrl, {
      body: JSON.stringify({ replace_original: true, text }),
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // The decision is already durable; a lost message edit costs cosmetics only.
  }
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const config = personalSlackConfig();
  if (!config.signingSecret || !authenticSlackRequest(request.headers, rawBody, config.signingSecret)) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 });
  }
  warnIfSlackWorkspaceUnpinned(config);

  // Interactivity arrives as application/x-www-form-urlencoded: payload=<json>.
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "") as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }
  if (payload.type !== "block_actions") return NextResponse.json({ ok: true });

  const team = (payload.team as Record<string, unknown> | undefined)?.id;
  const user = (payload.user as Record<string, unknown> | undefined)?.id;
  const responseUrl = typeof payload.response_url === "string" ? payload.response_url : "";
  const actions = Array.isArray(payload.actions) ? (payload.actions as Array<Record<string, unknown>>) : [];
  const action = actions.find(
    (entry) => entry.action_id === "approval_approve" || entry.action_id === "approval_deny",
  );
  if (!action) return NextResponse.json({ ok: true });

  const approvalId = typeof action.value === "string" ? action.value : "";
  if (
    typeof team !== "string" || !SLACK_ID.test(team)
    || typeof user !== "string" || !SLACK_ID.test(user)
    || !UUID.test(approvalId)
    || !responseUrl.startsWith("https://hooks.slack.com/")
    // Single-workspace gate: once pinned, a foreign workspace that somehow
    // obtained a valid signature (e.g. the app installed elsewhere with a
    // shared signing secret) is rejected rather than allowed to action
    // approvals. Unset teamId keeps the old accept-any-workspace behavior.
    || (config.teamId !== null && config.teamId !== team)
  ) {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }

  const decision = action.action_id === "approval_approve" ? "approved" : "denied";
  const outcome = await decide(team, user, approvalId, decision);
  if (outcome === "done") {
    await replaceCard(
      responseUrl,
      decision === "approved" ? "✅ Approved — Saad is sending it now." : "🚫 Denied. Saad will not send it.",
    );
  } else if (outcome === "not_actionable") {
    await replaceCard(responseUrl, "This one already expired or was handled in the Hub.");
  } else {
    await replaceCard(responseUrl, "This Slack account isn't linked to a Stack workspace.");
  }
  return NextResponse.json({ ok: true });
}
