import { NextResponse, type NextRequest } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { recordAuditEvent } from "@/lib/hermes/audit";
import {
  credentialBroker,
  removeBrokerCredential,
  validateBrokerCredential,
} from "@/lib/hermes/model-credential-broker";
import { refreshModelRoutes } from "@/lib/hermes/model-routes-refresh";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function loadConnection(id: string, userId: string) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("model_connections")
    .select("id,provider,broker_reference,status")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  return { supabase, connection: data };
}

/** Test connection: re-validate the stored key against the provider. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const [{ id }, identity] = await Promise.all([context.params, requireDashboardIdentity()]);
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (!UUID.test(id)) return NextResponse.json({ error: "Invalid connection." }, { status: 400 });
    if (!rateLimit(`model-connection-test:${identity.userId}`, { limit: 10, windowSeconds: 3600 })) {
      return NextResponse.json({ error: "Too many attempts — try again later." }, { status: 429 });
    }
    const broker = credentialBroker();
    if (!broker) {
      return NextResponse.json({ error: "The private model credential broker is not configured yet." }, { status: 503 });
    }
    const { connection } = await loadConnection(id, identity.userId);
    if (!connection) return NextResponse.json({ error: "Connection not found." }, { status: 404 });
    const verdict = await validateBrokerCredential(broker, connection.broker_reference);
    if (verdict === "valid") {
      return NextResponse.json({ ok: true, provider: connection.provider });
    }
    if (verdict === "rejected") {
      return NextResponse.json(
        { error: "The key was revoked by the provider — replace it.", ok: false },
        { status: 502 },
      );
    }
    return NextResponse.json(
      { error: "The provider could not be reached. Try again shortly.", ok: false },
      { status: 503 },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "The connection test failed." }, { status: 502 });
  }
}

/** Remove key: delete broker custody, mark the row revoked, and fall back to
 * the company model when this key was the active preference. */
export async function DELETE(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const [{ id }, identity] = await Promise.all([context.params, requireDashboardIdentity()]);
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (!UUID.test(id)) return NextResponse.json({ error: "Invalid connection." }, { status: 400 });
    const { supabase, connection } = await loadConnection(id, identity.userId);
    if (!connection) return NextResponse.json({ error: "Connection not found." }, { status: 404 });

    // Custody first: a row marked revoked while the key file lives on would be
    // the exact dishonesty this feature exists to end. Broker-not-configured is
    // the one case with nothing to delete.
    const broker = credentialBroker();
    if (broker) {
      const removed = await removeBrokerCredential(broker, connection.broker_reference);
      if (!removed) {
        return NextResponse.json(
          { error: "The credential broker could not delete the key. Nothing was changed — try again." },
          { status: 502 },
        );
      }
    }

    const { error: updateError } = await supabase
      .from("model_connections")
      .update({ status: "revoked", updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", identity.userId);
    if (updateError) {
      return NextResponse.json({ error: "The key was deleted but the connection row could not be updated." }, { status: 502 });
    }

    // If this key was the active personal preference, fall back to the
    // company-sponsored model rather than leaving a dangling selection.
    const { data: preferences } = await supabase
      .from("workspace_model_preferences")
      .select("id,workspace_mode")
      .eq("user_id", identity.userId)
      .eq("personal_model_connection_id", id);
    let fallback = false;
    for (const preference of preferences ?? []) {
      const { error: preferenceError } = await supabase
        .from("workspace_model_preferences")
        .update({ model_source: "company", personal_model_connection_id: null })
        .eq("id", preference.id);
      if (!preferenceError) fallback = true;
    }

    void recordAuditEvent({
      actorId: identity.userId,
      actorType: "user",
      eventType: "model.credential_removed",
      metadata: { provider: connection.provider },
      objectId: connection.id,
      objectType: "model_connection",
      organizationId: identity.organizationId,
      subjectUserId: identity.userId,
    });
    const routes = await refreshModelRoutes();
    return NextResponse.json({ fallback, removed: true, routesRefreshed: routes.ok, routesError: routes.error ?? null });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "The key could not be removed." }, { status: 502 });
  }
}
