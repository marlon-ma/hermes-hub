import { NextResponse } from "next/server";
import { captureServerException } from "@/lib/observability/sentry-server";

/**
 * First-party sink for the root error boundary (app/global-error.tsx).
 * The Sentry DSN stays server-only; the client sends just an error name,
 * message and React digest — no URLs, no stacks, no user content — and this
 * route forwards a scrubbed event. Always 204: error reporting must never
 * become an error source.
 */
export async function POST(request: Request): Promise<NextResponse> {
  if (process.env.SENTRY_DSN_HUB) {
    try {
      const body = (await request.json()) as { name?: unknown; message?: unknown; digest?: unknown };
      const name = String(body.name ?? "ClientError").slice(0, 250);
      const message = String(body.message ?? "").slice(0, 250);
      const digest = body.digest ? String(body.digest).slice(0, 250) : undefined;
      const error = new Error(message);
      error.name = name;
      error.stack = undefined; // client stacks are minified noise; digest is the identity
      await captureServerException(error, { digest, tags: { origin: "client" } });
    } catch {
      // fall through to 204
    }
  }
  return new NextResponse(null, { status: 204 });
}
