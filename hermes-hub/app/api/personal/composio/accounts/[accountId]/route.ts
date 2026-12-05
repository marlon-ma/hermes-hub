// /api/personal/composio/accounts/[accountId] — detail (GET), enable/disable
// (PATCH), and revoke+delete (DELETE) for one of the caller's connected
// Composio accounts (plan Task 6). Thin wrapper: logic and tests live in
// lib/composio/connect.ts. The path id is a LOCAL row id resolved by
// (id, user_id) first — browser-supplied Composio ids are never forwarded,
// and non-owned rows 404 before any Composio call.

import { NextResponse, type NextRequest } from "next/server";

import { PersonalComposioClient } from "@/lib/composio/client";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import {
  createComposioConnectApi,
  createSupabaseConnectStore,
  handleAccountDelete,
  handleAccountDetail,
  handleAccountPatch,
  type ConnectHandlerDeps,
  type EnabledComposioConfig,
} from "@/lib/composio/connect";
import { createComposioTransport } from "@/lib/composio/transport";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { resolvePersonalRuntimeId } from "@/lib/hermes/personal-runtime";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

type RouteParams = { params: Promise<{ accountId: string }> };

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

export async function GET(_request: NextRequest, context: RouteParams) {
  const { accountId } = await context.params;
  const result = await handleAccountDetail(buildDeps(), accountId);
  return NextResponse.json(result.body, { status: result.status });
}

export async function PATCH(request: NextRequest, context: RouteParams) {
  const { accountId } = await context.params;
  const body: unknown = await request.json().catch(() => null);
  const result = await handleAccountPatch(buildDeps(), accountId, body);
  return NextResponse.json(result.body, { status: result.status });
}

export async function DELETE(_request: NextRequest, context: RouteParams) {
  const { accountId } = await context.params;
  const result = await handleAccountDelete(buildDeps(), accountId);
  return NextResponse.json(result.body, { status: result.status });
}
