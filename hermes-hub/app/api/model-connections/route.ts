import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { isValidModelId } from "@/lib/hermes/model-catalog";
import { createClient } from "@/lib/supabase/server";
import { credentialBroker } from "@/lib/hermes/model-credential-broker";
import { refreshModelRoutes } from "@/lib/hermes/model-routes-refresh";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";

const PROVIDERS = new Set(["deepseek", "openai", "anthropic", "google", "openrouter"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type BrokerResponse = {
  accountHint?: unknown;
  brokerReference?: unknown;
  defaultModel?: unknown;
};

// Truthful UI state, per provider: gateway.py's PERSONAL_PROVIDER_UPSTREAMS
// resolves per-user credentials for the providers that speak the OpenAI wire.
// Anthropic qualifies via its OpenAI SDK compatibility layer — with real
// caveats noted in gateway.py, but it does route. Google/Gemini is the one
// that stays stored-but-unrouted: the key is held under the same custody, and
// gateway.py fails those requests closed rather than silently spending the
// company key (SEC-2/SEC-3 in .sweep/wiring/REVIEW_FIXES.md). Keep this in
// sync with model-gateway/gateway.py's PERSONAL_PROVIDER_UPSTREAMS.
const ROUTING_LIVE_PROVIDERS = new Set(["anthropic", "deepseek", "openai", "openrouter"]);

// Whether bring-your-own-key is wired on this deployment. A credential-custody
// product must never solicit a secret it will discard with a 503, so the UI
// asks this before it renders the token field. No secret is involved — this
// only reports whether the broker env is configured.
export async function GET() {
  try {
    await requireDashboardIdentity();
    return NextResponse.json({
      available: credentialBroker() !== null,
      routingProviders: [...ROUTING_LIVE_PROVIDERS],
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ available: false, routingProviders: [] });
  }
}

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (!rateLimit(`model-connections:${identity.userId}`, { limit: 5, windowSeconds: 3600 })) {
      return NextResponse.json({ error: "Too many attempts — try again later." }, { status: 429 });
    }
    const body = await request.json() as Record<string, unknown>;
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (!PROVIDERS.has(provider) || token.length < 20 || token.length > 4096 || /\s/.test(token)) {
      return NextResponse.json({ error: "Enter a valid provider API token." }, { status: 400 });
    }
    // The model the person picked in the catalog rides along with the key, so
    // a fresh connection lands already pointed at the model they chose rather
    // than whatever the broker guesses as a default.
    const requestedModel = typeof body.defaultModel === "string" ? body.defaultModel.trim() : "";
    if (requestedModel && !isValidModelId(requestedModel)) {
      return NextResponse.json({ error: "Enter a valid model id." }, { status: 400 });
    }

    const broker = credentialBroker();
    if (!broker) {
      return NextResponse.json({ error: "The private model credential broker is not configured yet." }, { status: 503 });
    }
    const brokerResponse = await fetch(broker.url, {
      body: JSON.stringify({ credential: token, organizationId: identity.organizationId, provider, userId: identity.userId }),
      cache: "no-store",
      headers: { Authorization: `Bearer ${broker.serviceToken}`, "Content-Type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });
    const brokerPayload = await brokerResponse.json().catch(() => ({})) as BrokerResponse;
    if (!brokerResponse.ok || typeof brokerPayload.brokerReference !== "string" || !brokerPayload.brokerReference.trim()) {
      return NextResponse.json({ error: "The provider rejected the credential or could not be reached." }, { status: 502 });
    }

    const accountHint = typeof brokerPayload.accountHint === "string" ? brokerPayload.accountHint.slice(0, 160) : null;
    const defaultModel = requestedModel
      || (typeof brokerPayload.defaultModel === "string" ? brokerPayload.defaultModel.slice(0, 128) : null);
    const brokerReference = brokerPayload.brokerReference.trim();
    const supabase = await createClient();
    const { data, error } = await supabase.from("model_connections").upsert({
      account_hint: accountHint,
      broker_reference: brokerReference,
      default_model: defaultModel,
      organization_id: identity.organizationId,
      provider,
      status: "connected",
      updated_at: new Date().toISOString(),
      user_id: identity.userId,
    }, { onConflict: "user_id,provider,broker_reference" }).select("id,provider,account_hint,default_model").single();
    if (error || !data) {
      return NextResponse.json({ error: "The model connection could not be saved." }, { status: 502 });
    }
    // Event-driven routing: the gateway re-reads its routes file on every
    // request, so a post-save refresh makes the new key live immediately.
    const routes = await refreshModelRoutes();
    return NextResponse.json({
      connection: { accountHint: data.account_hint, defaultModel: data.default_model, id: data.id, provider: data.provider },
      routesRefreshed: routes.ok,
      routesError: routes.error ?? null,
    }, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "The model provider could not be connected." }, { status: 502 });
  }
}

// Switch which model an already-connected provider points at. No secret is
// involved — the key stays in the broker; this only edits default_model on the
// caller's own connection row.
export async function PATCH(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const body = await request.json() as Record<string, unknown>;
    const connectionId = typeof body.connectionId === "string" ? body.connectionId : "";
    const defaultModel = typeof body.defaultModel === "string" ? body.defaultModel.trim() : "";
    if (!UUID.test(connectionId) || !isValidModelId(defaultModel)) {
      return NextResponse.json({ error: "Choose a valid connection and model id." }, { status: 400 });
    }
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("model_connections")
      .update({ default_model: defaultModel, updated_at: new Date().toISOString() })
      .eq("id", connectionId)
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .select("id,provider,account_hint,default_model")
      .single();
    if (error || !data) {
      return NextResponse.json({ error: "The model could not be updated." }, { status: 404 });
    }
    const routes = await refreshModelRoutes();
    return NextResponse.json({
      connection: { accountHint: data.account_hint, defaultModel: data.default_model, id: data.id, provider: data.provider },
      routesRefreshed: routes.ok,
      routesError: routes.error ?? null,
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    return NextResponse.json({ error: "The model could not be updated." }, { status: 502 });
  }
}
