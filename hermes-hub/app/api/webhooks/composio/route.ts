// POST /api/webhooks/composio — the Composio PROJECT webhook (plan Task 12,
// security invariant 10). Thin wrapper: verification, claim checking,
// minimization, rate limiting, and rail enqueue all live (and are tested) in
// lib/composio/triggers.ts handleComposioWebhook.
//
// This route is unauthenticated by nature (Composio cannot carry a Supabase
// session): the RAW request body is HMAC-verified against
// COMPOSIO_WEBHOOK_SECRET before any parsing, and every post-verification
// outcome is a bare 202 with zero error detail. Events reach ONLY the owning
// user's Personal Runtime, via the existing personal_trigger_fires rail.
//
// NOTE (wiring, same as /api/hooks/): proxy.ts must exempt
// /api/webhooks/composio from the login redirect or Composio's POST is 307'd
// to the sign-in page. proxy.ts is outside this task's file list — add the
// exemption alongside the /api/hooks/ entry when wiring up the Composio
// dashboard webhook.
//
// COMPOSIO_WEBHOOK_SECRET is read here (not in getPersonalComposioConfig):
// the shared config module fails closed when ANY enabled-mode variable is
// missing, and the webhook secret only exists once a Composio dashboard
// webhook is registered — Connect Links and catalog must keep working before
// that. A missing secret 503s every delivery instead.

import { NextResponse, type NextRequest } from "next/server";

import { getPersonalComposioConfig } from "@/lib/composio/config";
import {
  createReplayGuard,
  createSupabaseTriggerRail,
  createSupabaseTriggerStore,
  createTriggerRateLimiter,
  handleComposioWebhook,
  type WebhookAuditEvent,
  type WebhookHandlerDeps,
} from "@/lib/composio/triggers";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

// Module-level: replay and rate-limit state persist across requests within
// one server process (plan Task 12: in-memory LRU / bucket). The row-level
// last_event_id dedupe inside the handler is the cross-process second layer.
const replayGuard = createReplayGuard();
const rateLimiter = createTriggerRateLimiter();

// IDs, outcome, and reason only — never payload fragments or credentials
// (security invariant 11).
function auditLog(event: WebhookAuditEvent): void {
  const trigger = event.triggerRowId !== undefined ? ` trigger=${event.triggerRowId}` : "";
  const eventId = event.eventId !== undefined ? ` event=${event.eventId.slice(0, 64)}` : "";
  console.log(`composio_webhook outcome=${event.outcome} reason=${event.reason}${trigger}${eventId}`);
}

function buildDeps(): WebhookHandlerDeps {
  return {
    getConfig: () => getPersonalComposioConfig(),
    webhookSecret: process.env.COMPOSIO_WEBHOOK_SECRET?.trim() || null,
    allowUntimedFallback:
      process.env.COMPOSIO_WEBHOOK_ALLOW_UNTIMED_FALLBACK === "true",
    createTriggerStore: () => createSupabaseTriggerStore(createAdminClient()),
    createRail: () => createSupabaseTriggerRail(createAdminClient()),
    replayGuard,
    rateLimiter,
    audit: auditLog,
  };
}

export async function POST(request: NextRequest) {
  // The RAW body string is what gets signature-verified — it must never be
  // re-serialized before verification.
  const rawBody = await request.text();
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const result = await handleComposioWebhook(buildDeps(), rawBody, headers);
  return NextResponse.json(result.body, { status: result.status });
}
