import "server-only";

import { lstat, readFile } from "node:fs/promises";
import { RuntimeRoutingError } from "@/lib/hermes/runtime-target";

export { agentPathFor, bearerFrom, hashPeerToken, mintPeerToken, splitAgentPath } from "@/lib/hermes/a2a-token";

/**
 * A2A inbound: the Hub is the front door for upstream's A2A listener.
 *
 * Each personal runtime runs the A2A platform plugin on a loopback port the
 * Hub can reach (runtime-targets.json `a2a_url`) and trusts exactly one peer,
 * "hub", whose token is `a2a_key`. External callers never hold that token:
 * they hold a Hub-issued peer token (a2a_peer_tokens, hash only), scoped to
 * one Agent. The route checks the Hub token, verifies the requested agent
 * path is that Agent's profile, and forwards with the runtime's hub token.
 */

export type A2ATarget = {
  runtimeId: string;
  a2aUrl: string;
  a2aKey: string;
};

const RUNTIME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[0-9]{2,5}$/;

export function isRuntimeId(value: unknown): value is string {
  return typeof value === "string" && RUNTIME_ID.test(value);
}


export async function loadA2ATarget(runtimeId: string): Promise<A2ATarget> {
  const path = process.env.HERMES_RUNTIME_TARGETS_FILE;
  if (!path) throw new RuntimeRoutingError("Saad runtime routing is not configured.", 503);
  let metadata;
  let raw: string;
  try {
    [metadata, raw] = await Promise.all([lstat(path), readFile(path, "utf8")]);
  } catch {
    throw new RuntimeRoutingError("Saad runtime routing is unavailable.", 503);
  }
  if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) {
    throw new RuntimeRoutingError("Saad runtime routing file must be private (mode 0600).", 503);
  }
  let entry: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidate = parsed[runtimeId];
    entry = candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate as Record<string, unknown> : undefined;
  } catch {
    throw new RuntimeRoutingError("Saad runtime routing file is invalid.", 503);
  }
  if (!entry) throw new RuntimeRoutingError("That runtime is not connected to this Hub.", 404);
  const a2aUrl = typeof entry.a2a_url === "string" ? entry.a2a_url.trim() : "";
  const a2aKey = typeof entry.a2a_key === "string" ? entry.a2a_key.trim() : "";
  if (!LOOPBACK.test(a2aUrl) || a2aKey.length < 16) {
    throw new RuntimeRoutingError("A2A is not enabled on this runtime yet.", 404);
  }
  return { runtimeId, a2aUrl, a2aKey };
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "content-length", "authorization"]);

/** Forward one request to the runtime's A2A listener as the "hub" peer. The
 *  response streams through untouched (SendStreamingMessage is SSE). */
export async function forwardToA2A(
  target: A2ATarget,
  path: string,
  request: Request,
  options: { body?: string | null; timeoutMs?: number } = {},
): Promise<Response> {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    headers.set(name, value);
  }
  headers.set("Authorization", `Bearer ${target.a2aKey}`);
  // Upstream builds the agent card URL from these when A2A_PUBLIC_URL is unset.
  const origin = new URL(request.url);
  headers.set("X-Forwarded-Host", origin.host);
  headers.set("X-Forwarded-Proto", origin.protocol.replace(":", ""));
  const upstream = await fetch(`${target.a2aUrl}${path}`, {
    body: request.method === "GET" || request.method === "HEAD" ? undefined : options.body ?? await request.text(),
    cache: "no-store",
    headers,
    method: request.method,
    // @ts-expect-error -- Node fetch supports duplex for streamed bodies.
    duplex: "half",
    signal: AbortSignal.timeout(options.timeoutMs ?? 330_000),
  });
  const responseHeaders = new Headers();
  for (const [name, value] of upstream.headers) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    responseHeaders.set(name, value);
  }
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(upstream.body, { headers: responseHeaders, status: upstream.status });
}
