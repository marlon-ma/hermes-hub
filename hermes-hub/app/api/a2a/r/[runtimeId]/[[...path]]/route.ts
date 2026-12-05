import { NextResponse } from "next/server";
import {
  agentPathFor,
  bearerFrom,
  forwardToA2A,
  hashPeerToken,
  isRuntimeId,
  loadA2ATarget,
  splitAgentPath,
} from "@/lib/hermes/a2a";
import { RuntimeRoutingError } from "@/lib/hermes/runtime-target";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const maxDuration = 330;

/**
 * Public A2A front door: https://<hub>/api/a2a/r/<runtimeId>/<agent-path>…
 *
 * GET  …/.well-known/agent-card.json (and /health) — public, like upstream.
 * POST …/  JSON-RPC (SendMessage, message/stream, tasks/*) — needs a
 *          Hub-issued peer token scoped to the Agent whose profile owns
 *          <agent-path>. The token is checked here by hash; the request is
 *          forwarded to the runtime's loopback A2A listener as the single
 *          trusted "hub" peer, so upstream's audit log and rate limit still
 *          see one identity per runtime while the Hub keeps the per-caller,
 *          per-Agent scoping upstream lacks.
 *
 * proxy.ts exempts /api/a2a/ from the login redirect.
 */

const MAX_BODY_BYTES = 262_144;

function failure(error: unknown) {
  if (error instanceof RuntimeRoutingError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return NextResponse.json({ error: "The agent is not reachable right now." }, { status: 502 });
}

export async function GET(request: Request, context: { params: Promise<{ runtimeId: string; path?: string[] }> }) {
  try {
    const { runtimeId, path } = await context.params;
    if (!isRuntimeId(runtimeId)) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const { agentPath, subpath } = splitAgentPath(path);
    const normalized = subpath.replace(/\/+$/, "") || "/";
    // Only the public surfaces; /metrics and topology stay inside.
    if (!["/.well-known/agent-card.json", "/.well-known/agent.json", "/health", "/"].includes(normalized)) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    const target = await loadA2ATarget(runtimeId);
    // Health/topology is loopback-or-authenticated upstream; forward it
    // unauthenticated so the runtime answers the public shape only.
    const stripped = new Request(request.url, { headers: new Headers(), method: "GET" });
    const response = await forwardToA2A({ ...target, a2aKey: normalized.startsWith("/.well-known") ? target.a2aKey : "" }, `${agentPath}${normalized}`, stripped, { timeoutMs: 15_000 });
    return response;
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, context: { params: Promise<{ runtimeId: string; path?: string[] }> }) {
  try {
    const { runtimeId, path } = await context.params;
    if (!isRuntimeId(runtimeId)) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const { agentPath, subpath, profile } = splitAgentPath(path);
    if ((subpath.replace(/\/+$/, "") || "/") !== "/") {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    const token = bearerFrom(request);
    if (!token || token.length > 256) {
      return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } }, { status: 401 });
    }
    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) {
      return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "payload too large" } }, { status: 413 });
    }

    const admin = createAdminClient();
    // One definer call resolves the token and the installation it may reach;
    // the service role deliberately has no table read on agent_installations.
    const { data: rows } = await admin.rpc("resolve_a2a_peer_token", { target_token_hash: hashPeerToken(token) });
    const grant = Array.isArray(rows)
      ? rows[0] as { agent_definition_id: string; runtime_id: string | null; profile: string | null; installation_status: string | null; peer_name: string } | undefined
      : undefined;
    if (!grant) {
      return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } }, { status: 401 });
    }
    // The token reaches exactly one Agent: its installation must live on this
    // runtime and own the requested agent path.
    if (!grant.runtime_id || grant.runtime_id !== runtimeId || grant.installation_status === "archived") {
      return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message: "forbidden" } }, { status: 403 });
    }
    if (agentPathFor(grant.profile) !== agentPath) {
      return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message: "forbidden: token is scoped to another agent" } }, { status: 403 });
    }
    void profile;
    const target = await loadA2ATarget(runtimeId);
    return await forwardToA2A(target, `${agentPath}/`, request, { body });
  } catch (error) {
    return failure(error);
  }
}
