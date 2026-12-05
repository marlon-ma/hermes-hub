import { NextResponse } from "next/server";
import { PersonalComposioClient } from "@/lib/composio/client";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import { derivePersonalComposioUserId } from "@/lib/composio/identity";
import { offboardPersonalComposio } from "@/lib/composio/offboarding";
import { createSupabaseComposioOffboardingStore } from "@/lib/composio/offboarding-store";
import { createComposioTransport } from "@/lib/composio/transport";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Hub-side Composio revocation, run BEFORE the worker teardown the RPC enqueues
// (offboarding ordering: a live provider grant must never outlast its control-
// plane visibility — see lib/composio/offboarding.ts). This is best-effort: any
// failure is logged (as a loggable tombstone / scrubbed message, never a raw
// uuid) and MUST NOT block request_personal_offboarding. It is idempotent, so
// the 'failed'-offboarding retry path re-runs exactly the remainder.
async function revokePersonalComposio(userId: string, organizationId: string): Promise<void> {
  try {
    const config = getPersonalComposioConfig();
    if (!config.enabled) return; // platform off → nothing to revoke

    const admin = createAdminClient();
    const { data: access, error: accessError } = await admin
      .from("runtime_workspace_access")
      .select("runtime_id")
      .eq("user_id", userId)
      .eq("organization_id", organizationId)
      .eq("workspace_mode", "personal")
      .eq("enabled", true)
      .maybeSingle();
    if (accessError) throw accessError;
    const runtimeId = access?.runtime_id ? String(access.runtime_id) : null;
    if (runtimeId === null) return; // no personal runtime → nothing to revoke

    const derivedComposioUserId = derivePersonalComposioUserId(config.idSalt, userId);
    const composio = new PersonalComposioClient(
      createComposioTransport({ apiKey: config.apiKey, baseUrl: config.baseUrl }),
    );
    const { store, client } = createSupabaseComposioOffboardingStore(
      admin,
      composio,
      derivedComposioUserId,
    );

    const tombstone = await offboardPersonalComposio({ client, store, userId, runtimeId });
    if (!tombstone.complete) {
      // The tombstone is designed to be loggable: digest + counts + scrubbed
      // failure messages, never the raw uuid.
      console.warn("personal_composio_offboard incomplete", JSON.stringify(tombstone));
    }
  } catch (error) {
    // Never block the offboarding RPC. Log a scrubbed summary only (no userId).
    console.error(
      "personal_composio_offboard failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

type OffboardingPerson = {
  user_id: string;
  email: string;
  role: string;
  membership_status: string;
  offboarding_status: string | null;
};

// Validate the target before service-role/provider side effects. The final
// SECURITY DEFINER RPC remains authoritative for membership transitions and
// queuing. These reads and external revocation are not an atomic transaction:
// a concurrent authorization change can still make that final RPC reject.
export async function POST(request: Request) {
  try {
    const identityPromise = requireCompanyBrainOperator();
    const bodyPromise = request.json() as Promise<Record<string, unknown>>;
    const [identity, body] = await Promise.all([identityPromise, bodyPromise]);

    const userId = typeof body.userId === "string" ? body.userId.toLowerCase() : "";
    const confirmEmail = typeof body.confirmEmail === "string" ? body.confirmEmail.trim() : "";
    if (!UUID.test(userId) || !confirmEmail) {
      return NextResponse.json({ error: "Type the person's email exactly to confirm." }, { status: 400 });
    }

    const supabase = await createClient();
    // This session-scoped RPC checks the caller's operator capability and only
    // returns people in this organization. Never resolve a supplied UUID using
    // the admin client before this gate has succeeded.
    const { data: peopleData, error: peopleError } = await supabase.rpc("list_company_people", {
      target_organization_id: identity.organizationId,
    });
    if (peopleError || !Array.isArray(peopleData)) {
      return NextResponse.json({ error: "Workspace access could not be verified." }, { status: 502 });
    }
    const people = peopleData as OffboardingPerson[];
    const person = people.find((entry) => entry.user_id === userId);
    if (!person) {
      return NextResponse.json({ error: "This person is not in your workspace." }, { status: 403 });
    }
    if (userId === identity.userId) {
      return NextResponse.json({ error: "You cannot retire your own workspace." }, { status: 409 });
    }
    if (person.membership_status === "revoked" || person.offboarding_status === "done") {
      return NextResponse.json({ error: "This workspace is already retired." }, { status: 409 });
    }
    if (person.offboarding_status === "pending" || person.offboarding_status === "running") {
      return NextResponse.json({ error: "This workspace is already being retired." }, { status: 409 });
    }
    if (typeof person.email !== "string" || confirmEmail.toLowerCase() !== person.email.toLowerCase()) {
      return NextResponse.json({ error: "Type the person's email exactly to confirm." }, { status: 400 });
    }
    const isAdmin = (role: string) => role === "admin" || role === "security_admin";
    if (isAdmin(person.role) && !people.some((entry) =>
      entry.user_id !== userId && entry.membership_status === "active" && isAdmin(entry.role)
    )) {
      return NextResponse.json({ error: "Assign another Company Brain admin first." }, { status: 409 });
    }

    // Revoke only the validated organization's connectors, before the RPC can
    // enqueue runtime teardown. Keep its final checks for concurrent changes.
    await revokePersonalComposio(userId, identity.organizationId);

    const { data, error } = await supabase.rpc("request_personal_offboarding", {
      target_email_confirmation: confirmEmail,
      target_user_id: userId,
    });
    if (error || !data) {
      const message = error?.message || "The workspace could not be retired.";
      const status =
        message.includes("email exactly") ? 400
        : message.includes("already") ? 409
        : message.includes("another Company Brain admin") || message.includes("your own") ? 409
        : message.includes("operator access") ? 403
        : 502;
      return NextResponse.json({ error: message }, { status });
    }
    return NextResponse.json({ offboardingId: data, status: "pending" }, { status: 202 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The workspace could not be retired." }, { status: 502 });
  }
}
