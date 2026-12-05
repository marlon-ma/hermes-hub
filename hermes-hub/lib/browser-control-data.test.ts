import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as experience from "./browser-experience.ts";
import type { BrowserControlData } from "./hermes/browser-control.ts";

const source = readFileSync(new URL("./hermes/browser-control.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
test("browser reads retain installation scope but expose the definition ID for chat navigation", async () => {
  const calls: unknown[][] = [];
  const rows: Record<string, object[]> = {
    agent_installations: [{ id: "installation-one", agent_definition_id: "definition-one", display_name: "Browser agent", agent_browser_policies: [{ enabled: true }] }],
    browser_profiles: [],
    browser_sessions: [{ id: "session-one", installation_id: "installation-one", action_counts: [{ count: 35 }] }],
    browser_actions: [],
  };
  const exports: { getBrowserControlData?: (identity: object, options: object) => Promise<BrowserControlData> } = {};
  runInNewContext(compiled, { exports, process: { env: {} }, require(name: string) {
    if (name === "server-only") return {};
    if (name === "@/lib/hermes/preview") return { previewMode: false };
    if (name === "@/lib/hermes/preview-fixtures") return {};
    if (name === "@/lib/supabase/config") return { hasSupabaseConfig: true };
    if (name === "@/lib/browser-experience") return experience;
    if (name === "@/lib/supabase/server") return { createClient: async () => ({ from(table: string) {
      const query: Record<string, unknown> = {};
      for (const method of ["select", "eq", "in", "order", "range", "limit"]) query[method] = (...args: unknown[]) => { calls.push([table, method, ...args]); return query; };
      query.then = (resolve: (value: unknown) => void) => resolve({ data: rows[table], error: null });
      return query;
    } }) };
    throw new Error(name);
  } });
  const data = await exports.getBrowserControlData!({ userId: "owner", organizationId: "org" }, { agentId: "installation-one" });
  assert.equal(data.available, true);
  assert.equal(data.agents[0]?.id, "installation-one");
  assert.equal(data.agents[0]?.agentDefinitionId, "definition-one");
  assert.equal(data.sessions[0]?.installationId, "installation-one");
  assert.equal(data.sessions[0]?.agentDefinitionId, "definition-one");
  assert.equal(data.sessions[0]?.actionCount, 35);
  assert.ok(calls.some(c => c[0] === "browser_sessions" && c[1] === "eq" && c[2] === "installation_id" && c[3] === "installation-one"));
  assert.ok(calls.some(c => c[0] === "agent_installations" && c[1] === "select" && String(c[2]).includes("agent_definition_id")));
});
