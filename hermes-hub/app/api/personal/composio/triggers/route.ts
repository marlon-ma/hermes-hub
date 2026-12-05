// /api/personal/composio/triggers — list recipes + the caller's automations
// (GET) and create one (POST) (plan Task 12). Thin wrapper: all logic and
// tests live in lib/composio/triggers.ts. The browser supplies only a recipe
// key and a LOCAL account row id; the account is resolved by (id, user_id)
// before any Composio call, and non-owned ids 404.

import { NextResponse, type NextRequest } from "next/server";

import { PersonalComposioClient } from "@/lib/composio/client";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import { createSupabaseConnectStore, type EnabledComposioConfig } from "@/lib/composio/connect";
import {
  createSupabaseTriggerRail,
  createSupabaseTriggerStore,
  handleTriggerCreate,
  handleTriggersList,
  type TriggerHandlerDeps,
} from "@/lib/composio/triggers";
import { createComposioTransport } from "@/lib/composio/transport";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { resolvePersonalRuntimeId } from "@/lib/hermes/personal-runtime";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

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
    // requireDashboardIdentity is request-cached, so this second call is free.
    resolveRuntimeId: async () => resolvePersonalRuntimeId(await requireDashboardIdentity()),
    createClient: (config) => new PersonalComposioClient(transportFor(config)),
    createAccountStore: () => createSupabaseConnectStore(createAdminClient()),
    createTriggerStore: () => createSupabaseTriggerStore(createAdminClient()),
    createRail: () => createSupabaseTriggerRail(createAdminClient()),
  };
}

export async function GET() {
  const result = await handleTriggersList(buildDeps());
  return NextResponse.json(result.body, { status: result.status });
}

export async function POST(request: NextRequest) {
  const body: unknown = await request.json().catch(() => null);
  const result = await handleTriggerCreate(buildDeps(), body);
  return NextResponse.json(result.body, { status: result.status });
}
