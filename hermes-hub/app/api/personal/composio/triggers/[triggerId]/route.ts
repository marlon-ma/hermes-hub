// /api/personal/composio/triggers/[triggerId] — enable/disable (PATCH) and
// remove (DELETE) one of the caller's Composio automations (plan Task 12).
// Thin wrapper: logic and tests live in lib/composio/triggers.ts. The path id
// is a LOCAL personal_composio_triggers row id resolved by (id, user_id)
// first — non-owned or unknown ids 404 before any Composio traffic, and
// DELETE removes the remote trigger instance only after verifying it belongs
// to the caller's derived Composio identity.

import { NextResponse, type NextRequest } from "next/server";

import { PersonalComposioClient } from "@/lib/composio/client";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import { createSupabaseConnectStore, type EnabledComposioConfig } from "@/lib/composio/connect";
import {
  createSupabaseTriggerRail,
  createSupabaseTriggerStore,
  handleTriggerDelete,
  handleTriggerPatch,
  type TriggerHandlerDeps,
} from "@/lib/composio/triggers";
import { createComposioTransport } from "@/lib/composio/transport";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { resolvePersonalRuntimeId } from "@/lib/hermes/personal-runtime";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

type RouteParams = { params: Promise<{ triggerId: string }> };

function transportFor(config: EnabledComposioConfig) {
  return createComposioTransport({ apiKey: config.apiKey, baseUrl: config.baseUrl });
}

function buildDeps(): TriggerHandlerDeps {
  return {
    requireIdentity: async () => {
      const identity = await requireDashboardIdentity();
      return { userId: identity.userId, organizationId: identity.organizationId };
    },
    getConfig: () => getPersonalComposioConfig(),
    resolveRuntimeId: async () => resolvePersonalRuntimeId(await requireDashboardIdentity()),
    createClient: (config) => new PersonalComposioClient(transportFor(config)),
    createAccountStore: () => createSupabaseConnectStore(createAdminClient()),
    createTriggerStore: () => createSupabaseTriggerStore(createAdminClient()),
    createRail: () => createSupabaseTriggerRail(createAdminClient()),
  };
}

export async function PATCH(request: NextRequest, context: RouteParams) {
  const { triggerId } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  const result = await handleTriggerPatch(buildDeps(), triggerId, body);
  return NextResponse.json(result.body, { status: result.status });
}

export async function DELETE(_request: NextRequest, context: RouteParams) {
  const { triggerId } = await context.params;
  const result = await handleTriggerDelete(buildDeps(), triggerId);
  if (result.body === null) {
    return new NextResponse(null, { status: result.status });
  }
  return NextResponse.json(result.body, { status: result.status });
}
