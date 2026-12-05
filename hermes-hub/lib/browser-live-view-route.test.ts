import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as view from "./browser-live-view.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../app/api/browser/live-view/authorize/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const secret = "local-view-route-fixture-".repeat(2);
const subject = { sid: "11111111-1111-4111-8111-111111111111", uid: "22222222-2222-4222-8222-222222222222", org: "33333333-3333-4333-8333-333333333333" };
const row = { id: subject.sid, owner_user_id: subject.uid, organization_id: subject.org,
  provider: "steel", provider_session_id: "44444444-4444-4444-8444-444444444444",
  status: "running", desired_state: "running", expires_at: new Date(Date.now() + 120_000).toISOString() };

function handler(result: { data: unknown; error: unknown }) {
  const exports: { POST?: (request: Request) => Promise<Response> } = {};
  const calls: Array<{ name: string; args: unknown }> = [];
  runInNewContext(compiled, { exports, Buffer, process: { env: { BROWSER_LIVEVIEW_SECRET: secret } },
    require(name: string) {
      if (name === "node:crypto") return require(name);
      if (name === "next/server") return { NextResponse: { json: (value: unknown, init: ResponseInit) => Response.json(value, init) } };
      if (name === "@/lib/browser-live-view") return view;
      if (name === "@/lib/supabase/admin") return { createAdminClient: () => ({
        rpc(name: string, args: unknown) { calls.push({ name, args }); return { maybeSingle: async () => result }; },
      }) };
      throw new Error(`Unexpected route dependency: ${name}`);
    },
  });
  return { post: exports.POST!, calls };
}

function request(body: unknown, authorization = `Bearer ${secret}`) {
  return new Request("https://hub.example/api/browser/live-view/authorize", {
    method: "POST", headers: { authorization, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

test("authorize route retains secret/ticket gates before its scoped database RPC", async () => {
  const route = handler({ data: row, error: null });
  assert.equal((await route.post(request({ subject }, ""))).status, 401);
  assert.equal((await route.post(request({ ticket: "invalid", subject }))).status, 403);
  const expired = view.mintBrowserViewTicket({ sessionId: subject.sid, userId: subject.uid, organizationId: subject.org }, secret, Date.now() - 70_000);
  assert.equal((await route.post(request({ ticket: expired }))).status, 403);
  assert.equal(route.calls.length, 0);
  const valid = view.mintBrowserViewTicket({ sessionId: subject.sid, userId: subject.uid, organizationId: subject.org }, secret);
  const response = await route.post(request({ ticket: valid }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.subject, subject);
  assert.equal(body.providerSessionId, row.provider_session_id);
  assert.equal(body.canControl, false);
  assert.ok(body.ticketExpiresAt > Date.now());
  assert.deepEqual(JSON.parse(JSON.stringify(route.calls)), [{ name: "authorize_browser_live_view", args: {
    p_session_id: subject.sid, p_user_id: subject.uid, p_organization_id: subject.org,
  } }]);
});

test("database faults stay distinct from denied or expired views", async () => {
  const unavailable = await handler({ data: null, error: { code: "42501", message: "private database details" } }).post(request({ subject }));
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: "View authorization unavailable" });
  for (const data of [null, { ...row, owner_user_id: subject.org }, { ...row, organization_id: subject.uid },
    { ...row, status: "cancelled" }, { ...row, expires_at: new Date(0).toISOString() }, { ...row, provider: "agent_browser" }]) {
    assert.equal((await handler({ data, error: null }).post(request({ subject }))).status, 403);
  }
});

test("revalidated view permits input only for current and desired takeover", async () => {
  for (const status of ["running", "paused", "takeover"]) {
    for (const desired_state of ["running", "paused", "takeover", "cancelled"]) {
      const response = await handler({ data: { ...row, status, desired_state }, error: null }).post(request({ subject }));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).canControl, status === "takeover" && desired_state === "takeover");
    }
  }
});
