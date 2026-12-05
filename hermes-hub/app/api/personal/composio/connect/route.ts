// POST /api/personal/composio/connect — start a callback-verified Composio
// Connect Link (plan Task 6). Thin wrapper: all logic and tests live in
// lib/composio/connect.ts; this file only wires server-only dependencies and
// translates the handler result into a NextResponse.

import { NextResponse, type NextRequest } from "next/server";

import { PersonalComposioClient } from "@/lib/composio/client";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import {
  CONNECT_COOKIE_PATH,
  createComposioConnectApi,
  createSupabaseConnectStore,
  handleConnectPost,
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
    // requireDashboardIdentity is request-cached, so this second call is free.
    resolveRuntimeId: async () => resolvePersonalRuntimeId(await requireDashboardIdentity()),
    createApi: (config) => createComposioConnectApi(transportFor(config)),
    createClient: (config) => new PersonalComposioClient(transportFor(config)),
    createStore: () => createSupabaseConnectStore(createAdminClient()),
  };
}

export async function POST(request: NextRequest) {
  const body: unknown = await request.json().catch(() => null);
  const result = await handleConnectPost(buildDeps(), body);
  const response = NextResponse.json(result.body, { status: result.status });
  if (result.setCookie) {
    response.cookies.set(result.setCookie.name, result.setCookie.value, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: CONNECT_COOKIE_PATH,
      maxAge: result.setCookie.maxAgeSeconds,
    });
  }
  return response;
}
