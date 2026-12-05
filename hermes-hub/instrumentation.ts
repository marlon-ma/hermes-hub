/**
 * Server error tracking (Next 16 instrumentation file convention).
 *
 * onRequestError receives every error the Next server captures — Server
 * Component renders, route handlers, server actions, proxy — and forwards a
 * scrubbed, SDK-free Sentry event (see lib/observability/sentry-server.ts for
 * the privacy rationale). No-op unless SENTRY_DSN_HUB is set.
 *
 * Scrubbing contract: request bodies/headers/cookies are never read (the
 * hook's `request` argument exposes headers, but we do not touch them), and
 * for the sensitive chat rails (/api/hermes/*, /api/personal/*) even the
 * request path is replaced by the route file path so nothing derived from
 * user input leaves the box.
 */
import type { Instrumentation } from "next";
import { captureServerException } from "@/lib/observability/sentry-server";

const SENSITIVE_PREFIXES = ["/api/hermes/", "/api/personal/"];

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (!process.env.SENTRY_DSN_HUB) return;
  // Node-only code lives behind a dynamic import so the edge bundle never
  // sees `process.on` (documented pattern; see instrumentation-node.ts).
  await import("./instrumentation-node");
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const path = request.path.split("?", 1)[0];
  const sensitive = SENSITIVE_PREFIXES.some((prefix) => path.startsWith(prefix));
  await captureServerException(error, {
    // For sensitive rails report only the route template, never the URL.
    requestPath: sensitive ? undefined : path,
    routePath: context.routePath,
    method: request.method,
    digest: typeof error === "object" && error !== null && "digest" in error ? String(error.digest) : undefined,
    tags: {
      origin: "onRequestError",
      routerKind: context.routerKind,
      routeType: context.routeType,
    },
  });
};
