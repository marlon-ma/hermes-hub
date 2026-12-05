import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as experience from "./browser-experience.ts";

const source = readFileSync(new URL("../app/api/browser/sessions/[sessionId]/actions/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
test("action history is owner-scoped, bounded and refuses foreign sessions", async () => {
  for (const owned of [false, true]) {
    const calls: unknown[][] = [];
    const exports: { GET?: (request: Request, context: unknown) => Promise<Response> } = {};
    let table = "";
    const query: Record<string, unknown> = {};
    for (const method of ["select", "eq", "order", "range"]) query[method] = (...args: unknown[]) => { calls.push([table, method, ...args]); return query; };
    query.maybeSingle = async () => ({ data: owned ? { id: "11111111-1111-4111-8111-111111111111" } : null, error: null });
    query.then = (resolve: (x: unknown) => void) => resolve({ data: [], error: null, count: 0 });
    runInNewContext(compiled, { exports, URL, Error, require(name: string) {
      if (name === "next/server") return { NextResponse: { json: Response.json } };
      if (name === "@/lib/browser-experience") return experience;
      if (name === "@/lib/hermes/dashboard-identity") return { DashboardAuthError: class extends Error {}, requireDashboardIdentity: async () => ({ userId: "owner", organizationId: "org" }) };
      if (name === "@/lib/supabase/server") return { createClient: async () => ({ from: (name: string) => { table = name; return query; } }) };
      throw new Error(name);
    } });
    const get = exports.GET!;
    const context = { params: Promise.resolve({ sessionId: "11111111-1111-4111-8111-111111111111" }) };
    assert.equal((await get(new Request("https://hub.test/api?offset=-1"), context)).status, 400);
    const response = await get(new Request("https://hub.test/api?offset=20"), context);
    assert.equal(response.status, owned ? 200 : 404);
    assert.ok(calls.some(c => c[0] === "browser_sessions" && c[1] === "eq" && c[2] === "owner_user_id" && c[3] === "owner"));
    if (!owned) assert.ok(!calls.some(c => c[0] === "browser_actions"));
    else {
      assert.ok(calls.some(c => c[0] === "browser_actions" && c[1] === "eq" && c[2] === "organization_id" && c[3] === "org"));
      assert.ok(calls.some(c => c[1] === "range" && c[2] === 20 && c[3] === 39));
      assert.equal((await response.json()).total, 0);
    }
  }
});
