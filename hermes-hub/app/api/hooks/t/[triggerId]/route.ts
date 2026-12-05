import { NextResponse } from "next/server";
import { createClient as createBareClient } from "@supabase/supabase-js";
import { getSupabaseConfig, hasSupabaseConfig } from "@/lib/supabase/config";

export const runtime = "nodejs";

/**
 * Public ingress for personal event triggers.
 *
 * The container's own webhook server is loopback-only, so external senders
 * (GitHub, generic webhooks) post here instead. Authentication is the
 * per-trigger secret (X-Trigger-Secret header, or ?key= for senders that
 * cannot set headers), validated inside the `enqueue_personal_trigger_fire`
 * definer against a stored sha256 — this route runs with the publishable key
 * and no user session, and learns nothing beyond pass/fail.
 *
 * NOTE: proxy.ts must exempt /api/hooks/ from the login redirect; fires are
 * claimed by the runtime worker using the same pattern as the Slack routes.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAYLOAD_BYTES = 262144;

export async function POST(
  request: Request,
  context: { params: Promise<{ triggerId: string }> },
) {
  const { triggerId } = await context.params;
  if (!UUID.test(triggerId) || !hasSupabaseConfig) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const url = new URL(request.url);
  const secret = request.headers.get("x-trigger-secret") ?? url.searchParams.get("key") ?? "";
  if (!secret || secret.length > 256) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const raw = await request.text();
  if (raw.length > MAX_PAYLOAD_BYTES) {
    return NextResponse.json(
      { error: "payload_too_large", detail: "Trigger payloads are limited to 256 KB." },
      { status: 413 },
    );
  }
  let payload: Record<string, unknown> = {};
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      } else {
        payload = { body: parsed };
      }
    } catch {
      return NextResponse.json({ error: "invalid_json" }, { status: 400 });
    }
  }

  const { url: supabaseUrl, publishableKey } = getSupabaseConfig();
  const supabase = createBareClient(supabaseUrl, publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data, error } = await supabase.rpc("enqueue_personal_trigger_fire", {
    target_trigger_id: triggerId,
    target_secret: secret,
    target_payload: payload,
  });
  if (error) {
    const message = error.message || "";
    if (message.includes("Unknown trigger")) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    if (message.includes("not active")) {
      return NextResponse.json({ error: "trigger_disabled" }, { status: 409 });
    }
    if (message.includes("Payload too large")) {
      return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
    }
    if (message.includes("Too many queued")) {
      return NextResponse.json({ error: "too_many_requests" }, { status: 429 });
    }
    return NextResponse.json({ error: "delivery_failed" }, { status: 502 });
  }
  return NextResponse.json({ id: data, status: "queued" }, { status: 202 });
}
