// HTTP transport for the Composio v3.1 REST API (plan Task 5, review doc
// §2.5: REST, not the SDK). This module is pure by injection: it never reads
// environment variables or secrets itself — the API key arrives as a
// parameter, sourced exclusively from `getPersonalComposioConfig()` in
// ./config, which carries the `server-only` guard. Tests exercise this file
// directly with fake keys (repo pattern: testable core, server-only wrapper).
//
// API contract notes (docs.composio.dev, fetched 2026-08-24):
// - Base URL: https://backend.composio.dev/api/v3.1 — v3.1 is current, v3 is
//   frozen with pinned defaults. The version prefix is appended here so
//   callers pass logical paths like "/connected_accounts".
// - Auth: `x-api-key: <project API key>` header on every endpoint.

export type ComposioHttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface ComposioTransportRequest {
  method: ComposioHttpMethod;
  /** Logical v3.1 path beginning with "/", e.g. "/connected_accounts". */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Per-request deadline; exceeding it rejects with ComposioTimeoutError. */
  timeoutMs?: number;
}

export interface ComposioTransportResponse {
  status: number;
  json: unknown;
}

export interface ComposioTransport {
  request(req: ComposioTransportRequest): Promise<ComposioTransportResponse>;
}

/** The request exceeded its deadline before Composio responded. */
export class ComposioTimeoutError extends Error {
  constructor(path: string, timeoutMs: number) {
    // Path only — never argument or credential material.
    super(`Composio request to ${path} timed out after ${timeoutMs}ms`);
    this.name = "ComposioTimeoutError";
  }
}

/** Current API version prefix. v3 is frozen; v3.1 is the live surface. */
export const COMPOSIO_API_VERSION_PREFIX = "/api/v3.1";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface ComposioTransportConfig {
  /** The personal-project API key. Sent only as the x-api-key header. */
  apiKey: string;
  /** Origin like "https://backend.composio.dev" (no version suffix). */
  baseUrl: string;
}

/**
 * Fetch-based transport. Network/JSON mechanics only — retry policy, response
 * validation, and ownership checks live in the client layer (./client).
 */
export function createComposioTransport(
  config: ComposioTransportConfig,
): ComposioTransport {
  const apiKey = config.apiKey;
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
    throw new Error("Composio transport requires a non-empty API key");
  }
  const base = config.baseUrl.replace(/\/+$/, "");

  return {
    async request(req: ComposioTransportRequest): Promise<ComposioTransportResponse> {
      const url = new URL(`${base}${COMPOSIO_API_VERSION_PREFIX}${req.path}`);
      for (const [name, value] of Object.entries(req.query ?? {})) {
        if (value === undefined) continue;
        url.searchParams.set(name, String(value));
      }

      const headers: Record<string, string> = {
        // Auth header per v3 docs; the key never appears in URLs or logs.
        "x-api-key": apiKey,
        ...req.headers,
      };
      let body: string | undefined;
      if (req.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(req.body);
      }

      const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      let response: Response;
      try {
        response = await fetch(url, {
          method: req.method,
          headers,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") {
          throw new ComposioTimeoutError(req.path, timeoutMs);
        }
        throw error;
      }

      let json: unknown = null;
      try {
        json = await response.json();
      } catch {
        // Non-JSON bodies (empty 204s, HTML error pages) surface as null;
        // the client layer decides based on status.
        json = null;
      }
      return { status: response.status, json };
    },
  };
}
