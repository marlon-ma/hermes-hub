// GET /api/personal/composio/callback — finalize a Composio Connect Link
// (plan Task 6). The encrypted single-use state cookie is required, the
// authenticated identity must match the user who started the flow (session
// fixation guard), and completion happens server-to-server. Thin wrapper:
// all logic and tests live in lib/composio/connect.ts.

import { NextResponse, type NextRequest } from "next/server";

import { PersonalComposioClient } from "@/lib/composio/client";
import { getPersonalComposioConfig } from "@/lib/composio/config";
import {
  CONNECT_COOKIE_NAME,
  CONNECT_COOKIE_PATH,
  createComposioConnectApi,
  createSupabaseConnectStore,
  handleConnectCallback,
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

/**
 * The public origin to send the browser back to.
 *
 * NOT `request.url`: the Hub runs behind Caddy on 127.0.0.1:3001, so Next sees
 * the internal address and a finished OAuth landed the user on
 * https://localhost:3001/connections?connectionSuccess=composio — a dead URL.
 * COMPOSIO_PERSONAL_CALLBACK_ORIGIN is already validated as a bare public
 * origin (it is the address Composio redirects the browser to in the first
 * place), so it is the authority here. Falls back to the request only when
 * Composio is disabled, where this route redirects to an error page anyway.
 */
function redirectBase(request: NextRequest): string {
  const config = getPersonalComposioConfig();
  return config.enabled ? config.callbackOrigin : request.url;
}

export async function GET(request: NextRequest) {
  const cookieValue = request.cookies.get(CONNECT_COOKIE_NAME)?.value ?? null;
  const result = await handleConnectCallback(buildDeps(), cookieValue);
  const response = NextResponse.redirect(new URL(result.path, redirectBase(request)));
  if (result.clearCookie) {
    // Single use: the state cookie is cleared on every outcome.
    response.cookies.set(CONNECT_COOKIE_NAME, "", {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: CONNECT_COOKIE_PATH,
      maxAge: 0,
    });
  }
  return response;
}
