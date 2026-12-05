import assert from "node:assert/strict";
import test from "node:test";
// Import the server-only-free implementation directly; the `rate-limit` barrel
// only adds a `server-only` guard that node --test cannot resolve.
import { crossOriginBlocked, originGuardBlocks, rateLimit } from "./edge-guards.ts";

const SITE = "https://hub.example.com";

// Minimal request stub mirroring what the proxy passes: a method plus a
// case-insensitive header getter.
function req(method: string, headers: Record<string, string> = {}) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { method, headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null } };
}

test("originGuardBlocks: cross-origin mutation is blocked", () => {
  process.env.NEXT_PUBLIC_SITE_URL = SITE;
  assert.equal(
    originGuardBlocks(req("POST", { origin: "https://evil.example.com" }), "/api/hermes/tasks"),
    true,
  );
  // Other mutating verbs are covered too.
  assert.equal(originGuardBlocks(req("PATCH", { origin: "https://evil.example.com" }), "/api/approvals"), true);
  assert.equal(originGuardBlocks(req("DELETE", { origin: "https://evil.example.com" }), "/api/agent-shares/1"), true);
});

test("originGuardBlocks: same-origin mutation is allowed", () => {
  process.env.NEXT_PUBLIC_SITE_URL = SITE;
  assert.equal(originGuardBlocks(req("POST", { origin: SITE }), "/api/hermes/tasks"), false);
  // Trailing-slash normalization must not cause a false block.
  assert.equal(originGuardBlocks(req("POST", { origin: `${SITE}/` }), "/api/hermes/tasks"), false);
});

test("originGuardBlocks: no Origin header (server-to-server) is allowed", () => {
  process.env.NEXT_PUBLIC_SITE_URL = SITE;
  assert.equal(originGuardBlocks(req("POST", {}), "/api/hermes/tasks"), false);
});

test("originGuardBlocks: GET/HEAD are never blocked", () => {
  process.env.NEXT_PUBLIC_SITE_URL = SITE;
  assert.equal(originGuardBlocks(req("GET", { origin: "https://evil.example.com" }), "/api/hermes/tasks"), false);
  assert.equal(originGuardBlocks(req("HEAD", { origin: "https://evil.example.com" }), "/api/hermes/tasks"), false);
});

test("originGuardBlocks: non-API paths (page/RSC nav) are not blocked", () => {
  process.env.NEXT_PUBLIC_SITE_URL = SITE;
  assert.equal(originGuardBlocks(req("POST", { origin: "https://evil.example.com" }), "/dashboard"), false);
});

test("crossOriginBlocked: no configured site fails open (unchanged)", () => {
  delete process.env.NEXT_PUBLIC_SITE_URL;
  assert.equal(crossOriginBlocked(req("POST", { origin: "https://evil.example.com" })), false);
});

test("rateLimit: allows N then trips on the N+1th hit", () => {
  const key = `test-trip:${Math.random()}`;
  const opts = { limit: 3, windowSeconds: 60 };
  assert.equal(rateLimit(key, opts), true);
  assert.equal(rateLimit(key, opts), true);
  assert.equal(rateLimit(key, opts), true);
  // Bucket now empty within the window.
  assert.equal(rateLimit(key, opts), false);
  assert.equal(rateLimit(key, opts), false);
});

test("rateLimit: distinct keys (per-IP) have independent buckets", () => {
  const opts = { limit: 1, windowSeconds: 60 };
  const a = `hooks:1.1.1.1:${Math.random()}`;
  const b = `hooks:2.2.2.2:${Math.random()}`;
  assert.equal(rateLimit(a, opts), true);
  assert.equal(rateLimit(a, opts), false);
  // A different IP is unaffected by the first IP exhausting its bucket.
  assert.equal(rateLimit(b, opts), true);
});
