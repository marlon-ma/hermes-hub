/**
 * Pure, framework-agnostic request guards shared by the proxy (middleware) and
 * individual API routes: an in-memory per-key rate limiter and the CSRF/origin
 * checks. This module is deliberately free of `server-only` so the logic stays
 * unit-testable under `node --test`; the `@/lib/hermes/rate-limit` barrel adds
 * the `server-only` guard for every runtime importer.
 *
 * The Hub is a single Node process today (one systemd unit per environment),
 * so process-local state is the honest scope — if the Hub ever runs more than
 * one replica, this must move to shared storage before the limits mean
 * anything. Buckets refill continuously; an empty bucket answers 429.
 */
type Bucket = { tokens: number; updatedAt: number };

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

export function rateLimit(
  key: string,
  { limit, windowSeconds }: { limit: number; windowSeconds: number },
): boolean {
  const now = Date.now();
  // Unbounded growth guard: drop the oldest entries wholesale — correctness
  // here is "roughly fair", not accounting.
  if (buckets.size > MAX_BUCKETS) {
    for (const oldest of [...buckets.keys()].slice(0, MAX_BUCKETS / 2)) buckets.delete(oldest);
  }
  const bucket = buckets.get(key) ?? { tokens: limit, updatedAt: now };
  const refill = ((now - bucket.updatedAt) / 1000) * (limit / windowSeconds);
  bucket.tokens = Math.min(limit, bucket.tokens + refill);
  bucket.updatedAt = now;
  if (bucket.tokens < 1) {
    buckets.set(key, bucket);
    return false;
  }
  bucket.tokens -= 1;
  buckets.set(key, bucket);
  return true;
}

/**
 * Belt-and-braces over SameSite=Lax for cookie-authenticated mutations: when
 * a browser sends an Origin header, it must match the configured site.
 */
export function crossOriginBlocked(request: { headers: { get(name: string): string | null } }): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  const site = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "");
  if (!site) return false;
  return origin.replace(/\/$/, "") !== site;
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Central CSRF/origin decision for the proxy choke point (H2): block a
 * cross-origin browser mutation on a session-authed API route so individual
 * routes no longer have to remember to call crossOriginBlocked() themselves.
 * GET/HEAD, non-API paths, and same-origin (or Origin-less) requests all pass.
 * The webhook allowlist is exempted by the proxy BEFORE this is consulted —
 * those routes authenticate by HMAC/secret and never carry a session.
 */
export function originGuardBlocks(
  request: { method: string; headers: { get(name: string): string | null } },
  pathname: string,
): boolean {
  if (!pathname.startsWith("/api/")) return false;
  if (!MUTATING_METHODS.has(request.method)) return false;
  return crossOriginBlocked(request);
}
