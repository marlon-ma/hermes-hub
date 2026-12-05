import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { channelBearer, isChannelRequest } from "./channel-auth.ts";

const token = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJl";
const id = "c333386d-60e4-43c5-8a6a-ae484f8d0824";
test("the extra chat entrance exposes only the existing chat/history/approval methods", () => {
  for (const [method, path] of [["GET", "/api/hermes/channel"], ["POST", "/api/hermes/chat"], ["GET", `/api/hermes/chat/${id}`], ["PATCH", `/api/hermes/chat/${id}`], ["GET", "/api/hermes/conversations"], ["GET", `/api/hermes/conversations/${id}`], ["GET", `/api/approvals/${id}`], ["PATCH", `/api/approvals/${id}`]]) {
    assert.equal(isChannelRequest(path, method), true, `${method} ${path}`);
  }
  for (const [method, path] of [["GET", "/api/settings"], ["DELETE", `/api/hermes/conversations/${id}`], ["POST", "/api/hermes/channel"], ["PATCH", "/api/approvals/.."], ["GET", "/my-saad"], ["GET", "/api/hermes/conversations/x%2f.."], ["GET", "/api/hermes/channel/other"]]) {
    assert.equal(isChannelRequest(path, method), false, `${method} ${path}`);
  }
});
test("missing authorization uses cookies but malformed authorization must not fall back", () => {
  assert.equal(channelBearer(null), undefined);
  assert.equal(channelBearer(`Bearer ${token}`), token);
  assert.equal(channelBearer(`bearer ${token}`), token);
  for (const value of ["", "Basic xyz", "Bearer ", "Bearer a b", "Bearer bad", `Bearer ${"a".repeat(17000)}`]) assert.throws(() => channelBearer(value));
});

test("the actual Supabase client isolates bearer requests from the browser cookie jar", async () => {
  const source = await readFile(new URL("../supabase/server.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let authorization: string | null = `Bearer ${token}`;
  let cookieReads = 0;
  let options: Record<string, unknown> | undefined;
  let kind = "";
  const modules: Record<string, unknown> = {
    "@supabase/ssr": { createServerClient: (_url: string, _key: string, opts: Record<string, unknown>) => { kind = "cookie"; options = opts; return {}; } },
    "@supabase/supabase-js": { createClient: (_url: string, _key: string, opts: Record<string, unknown>) => { kind = "bearer"; options = opts; return {}; } },
    "next/headers": { headers: async () => new Headers(authorization === null ? {} : { authorization }), cookies: async () => { cookieReads++; return { getAll: () => [{ name: "other-user", value: "session" }], set: () => {} }; } },
    "@/lib/supabase/config": { getSupabaseConfig: () => ({ url: "https://project.supabase.co", publishableKey: "public-key" }) },
    "@/lib/hermes/channel-auth": { channelBearer },
  };
  const exports: { createClient?: () => Promise<unknown> } = {};
  new Function("require", "exports", compiled)((name: string) => { assert.ok(name in modules, name); return modules[name]; }, exports);
  await exports.createClient!();
  assert.equal(kind, "bearer");
  assert.equal(cookieReads, 0);
  assert.deepEqual(options?.global, { headers: { Authorization: `Bearer ${token}` } });
  authorization = "Bearer invalid";
  await assert.rejects(exports.createClient!());
  assert.equal(cookieReads, 0);
  authorization = null;
  await exports.createClient!();
  assert.equal(kind, "cookie");
  assert.equal(cookieReads, 1);
});

test("the actual identity resolver verifies the selected JWT and requires active membership", async () => {
  const source = await readFile(new URL("./dashboard-identity.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let claims: Record<string, unknown> | undefined = { sub: "token-owner", email: "owner@example.test" };
  let membership = true;
  const filters: Array<[string, unknown]> = [];
  const query = { select: () => query, eq: (key: string, value: unknown) => { filters.push([key, value]); return query; }, order: () => query, limit: async () => ({ data: membership ? [{ organization_id: "owner-org", role: "employee" }] : [], error: null }) };
  let verified: string | undefined;
  const headerFailure: { value?: Error } = {};
  const modules: Record<string, unknown> = {
    "server-only": {}, "react": { cache: (fn: unknown) => fn },
    "next/headers": { headers: async () => { if (headerFailure.value) throw headerFailure.value; return new Headers({ authorization: `Bearer ${token}` }); } },
    "@/lib/hermes/channel-auth": { channelBearer },
    "@/lib/supabase/config": { hasSupabaseConfig: true },
    "@/lib/supabase/server": { createClient: async () => ({ auth: { getClaims: async (jwt: string) => { verified = jwt; return { data: { claims }, error: null }; } }, from: () => query }) },
  };
  const exports: { requireDashboardIdentity?: () => Promise<{ userId: string; organizationId: string }> } = {};
  new Function("require", "exports", compiled)((name: string) => { assert.ok(name in modules, name); return modules[name]; }, exports);
  const identity = await exports.requireDashboardIdentity!();
  assert.equal(verified, token);
  assert.equal(identity.userId, "token-owner");
  assert.equal(identity.organizationId, "owner-org");
  assert.ok(filters.some(([key, value]) => key === "user_id" && value === "token-owner"));
  assert.ok(filters.some(([key, value]) => key === "status" && value === "active"));
  membership = false;
  await assert.rejects(exports.requireDashboardIdentity!(), { status: 403 });
  claims = undefined;
  await assert.rejects(exports.requireDashboardIdentity!(), { status: 401 });
  headerFailure.value = new Error("DYNAMIC_SERVER_USAGE");
  await assert.rejects(exports.requireDashboardIdentity!(), error => error === headerFailure.value, "Next request-context bailout must not become a login error");
});

test("the actual proxy never redirects a channel token or lets it into management APIs", async () => {
  const source = await readFile(new URL("../../proxy.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  let cookieSessions = 0;
  const rateKeys: string[] = [];
  const modules: Record<string, unknown> = {
    "next/server": { NextResponse: { json: Response.json, next: () => new Response(null, { status: 204 }) } },
    "@/lib/hermes/channel-auth": { channelBearer, isChannelRequest },
    "@/lib/hermes/rate-limit": { rateLimit: (key: string) => { rateKeys.push(key); return true; }, originGuardBlocks: (request: Request) => request.headers.get("origin") === "https://foreign.test" },
    "@/lib/supabase/config": { hasSupabaseConfig: true },
    "@/lib/supabase/proxy": { updateSession: async () => { cookieSessions++; return new Response(null, { status: 200 }); } },
  };
  const exports: { proxy?: (request: Request) => Promise<Response> } = {};
  new Function("require", "exports", compiled)((name: string) => { assert.ok(name in modules, name); return modules[name]; }, exports);
  async function call(path: string, authorization: string | null, origin?: string) {
    const request = new Request(`https://hub.test${path}`, { headers: { ...(authorization === null ? {} : { authorization }), ...(origin ? { origin } : {}) } });
    Object.assign(request, { nextUrl: new URL(request.url) });
    return exports.proxy!(request);
  }
  assert.equal((await call("/api/hermes/channel", `Bearer ${token}`)).status, 204);
  assert.equal((await call("/api/hermes/channel", "Bearer invalid")).status, 401);
  assert.equal((await call("/api/company-settings", `Bearer ${token}`)).status, 403);
  assert.equal((await call("/api/hermes/channel", `Bearer ${token}`, "https://foreign.test")).status, 403);
  assert.equal(cookieSessions, 0);
  assert.equal((await call("/api/hermes/channel", `Bearer ${token}other`)).status, 204);
  assert.notEqual(rateKeys[0], rateKeys[1], "different users behind one relay must not share the same read quota");
  assert.ok(rateKeys.every(key => !key.includes(token)), "never store raw tokens as limiter keys");
  assert.equal((await call("/api/hermes/channel", null)).status, 200);
  assert.equal(cookieSessions, 1);
});
