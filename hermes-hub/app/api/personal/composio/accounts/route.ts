// GET /api/personal/composio/accounts — the caller's own connected Composio
// accounts (plan Task 6). Thin wrapper: logic and tests live in
// lib/composio/connect.ts. Rows are scoped server-side to the authenticated
// identity; the browser never supplies user or account scoping.

import { NextResponse } from "next/server";

import { PersonalComposioClient } from "@/lib/composio/client";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import {
  createComposioConnectApi,
  createSupabaseConnectStore,
  handleAccountsList,
  type ConnectHandlerDeps,
  type EnabledComposioConfig,
} from "@/lib/composio/connect";
import { createComposioTransport } from "@/lib/composio/transport";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { resolvePersonalRuntimeId } from "@/lib/hermes/personal-runtime";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

function transportFor(config: EnabledComposioConfig) {
  return createComposioTransport({ apiKey: config.apiKey, baseUrl: config.baseUrl });
}

function buildDeps(): ConnectHandlerDeps {
  return {
    requireIdentity: () => requireDashboardIdentity(),
    getConfig: () => getPersonalComposioConfig(),
    resolveRuntimeId: async () => resolvePersonalRuntimeId(await requireDashboardIdentity()),
    createApi: (config) => createComposioConnectApi(transportFor(config)),
    createClient: (config) => new PersonalComposioClient(transportFor(config)),
    createStore: () => createSupabaseConnectStore(createAdminClient()),
  };
}

export async function GET() {
  const result = await handleAccountsList(buildDeps());
  return NextResponse.json(result.body, { status: result.status });
}
