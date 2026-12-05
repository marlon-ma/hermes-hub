import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { agentMessageState } from "../agent-message-state.ts";
import { loadUiPrimitives } from "./ui-primitives-for-tests.ts";

async function moduleAt(path: string, dependencies: Record<string, unknown>) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

const sharedHeader = await moduleAt("../../components/workspace-page.tsx", {
  "react/jsx-runtime": jsx,
  "./workspace-page.module.css": { __esModule: true, default: {} },
});

const ui = await loadUiPrimitives(moduleAt);

const dependencies = {
  "@/components/workspace-page": sharedHeader,
  "@/components/ui": ui,
  react: React,
  "react/jsx-runtime": jsx,
  "next/link": { __esModule: true, default: "a" },
  "next/navigation": { useRouter: () => ({ refresh() {} }) },
  "lucide-react": Object.fromEntries(["ArrowLeft", "ArrowDownLeft", "ArrowUpRight", "LoaderCircle", "RotateCcw", "CircleAlert", "NotebookText", "CalendarClock", "Search"].map((name) => [name, "span"])),
  "./workspace-experience.module.css": { __esModule: true, default: {} },
  "@/components/agent-page-nav": { AgentPageNav: () => null },
  "@/components/agent-description-editor": { AgentDescriptionEditor: () => React.createElement("button", null, "Edit description") },
  "@/components/agent-tab-feedback": { AgentTabFeedback: ({ message }: { message: string }) => React.createElement("p", { role: "alert" }, message) },
  "@/components/use-adaptive-poll": { useAdaptivePoll: () => undefined },
  "@/lib/agent-message-state": { agentMessageState },
  "@/components/chat-markdown": { ChatMarkdown: ({ content }: { content: string }) => React.createElement("article", null, content) },
};

test("actual message component renders terminal no-reply and recoverable failure states", async () => {
  const { AgentPeerMessages } = await moduleAt("../../components/agent-peer-messages.tsx", dependencies);
  const component = AgentPeerMessages as React.ComponentType<Record<string, unknown>>;
  const common = { agentId: "agent", name: "Researcher" };
  const html = renderToStaticMarkup(React.createElement(component, { ...common, messages: [{ id: "message", direction: "sent", counterpartName: "Writer", counterpartAgentId: null, status: "succeeded", reply: null, body: "Request", createdAt: "2026-09-07T00:00:00Z" }] }));
  assert.match(html, /Completed without a text reply/);
  assert.doesNotMatch(html, /Queued for delivery|Waiting for the reply/);
  const failed = renderToStaticMarkup(React.createElement(component, { ...common, messages: [], failure: "Connection interrupted" }));
  assert.match(failed, /Connection interrupted/);
  assert.doesNotMatch(failed, /No messages yet/);
});

test("actual notebook reader keeps its shelf on initial read failure and distinguishes an empty file", async () => {
  const { ProfileNotebooks } = await moduleAt("../../components/profile-notebooks.tsx", dependencies);
  const component = ProfileNotebooks as React.ComponentType<Record<string, unknown>>;
  const props = { agentId: "agent", agentName: "Researcher", initialName: "notes.md", initialContent: "", notebooks: [{ name: "notes.md", bytes: 0, updatedAt: null }] };
  const failed = renderToStaticMarkup(React.createElement(component, { ...props, initialOpenError: "Runtime unavailable" }));
  assert.match(failed, /aria-label="Notebooks"/);
  assert.match(failed, /Runtime unavailable/);
  assert.match(failed, /Try again/);
  assert.doesNotMatch(failed, /This notebook is empty/);
  const empty = renderToStaticMarkup(React.createElement(component, props));
  assert.match(empty, /This notebook is empty/);
  assert.doesNotMatch(empty, /Pick a notebook/);
});

test("actual results component labels artifacts without claiming execution success", async () => {
  const { ScheduledResults } = await moduleAt("../../components/scheduled-results.tsx", dependencies);
  const component = ScheduledResults as React.ComponentType<Record<string, unknown>>;
  const html = renderToStaticMarkup(React.createElement(component, { agentId: "agent", agentName: "Researcher", output: { jobId: "job", jobName: "Daily", profile: "default", skill: "researcher", runs: [{ id: "2026-09-07_00-00-00.md", at: null, localTime: "2026-09-07 00:00:00", body: "", kind: "silent", executionId: null }] } }));
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /No new report/);
  assert.match(html, /default/);
  assert.match(html, /researcher/);
  assert.match(html, /Execution status unknown/);
  assert.match(html, /2026-09-07 00:00:00/);
  assert.doesNotMatch(html, /finished without|completed run/i);
  assert.match(html, /Refresh results/);
});

test("results distinguish unavailable provenance, unreadable history, and a failure artifact", async () => {
  const { ScheduledResults } = await moduleAt("../../components/scheduled-results.tsx", dependencies);
  const component = ScheduledResults as React.ComponentType<Record<string, unknown>>;
  const render = (props: Record<string, unknown>) => renderToStaticMarkup(React.createElement(component, { agentName: "Researcher", ...props }));
  assert.match(render({ output: null }), /No linked routine/);
  const failedRead = render({ output: null, failure: "Unsafe output path" });
  assert.match(failedRead, /role="alert"/);
  assert.match(failedRead, /Unsafe output path/);
  assert.doesNotMatch(failedRead, /No linked routine|Nothing is lost/);
  const output = { jobName: "AI research", profile: "default", skill: "researcher", runs: [{ id: "artifact", localTime: "2026-09-09 09:00:00", kind: "failed", body: "private prompt", executionId: null }] };
  const failure = render({ output });
  assert.match(failure, /saved scheduler record reports a failure/);
  assert.doesNotMatch(failure, /private prompt/);
  assert.match(render({ output: { ...output, runs: [] } }), /No saved output yet/);
});

test("message loader propagates database failure instead of returning empty history", async () => {
  const query = { select() { return query; }, eq() { return query; }, or() { return query; }, order() { return query; }, limit: async () => ({ data: null, error: { message: "offline" } }) };
  const { getAgentPeerMessages } = await moduleAt("./agent-messages.ts", { "server-only": {}, "@/lib/supabase/server": { createClient: async () => ({ from: () => query }) } });
  await assert.rejects((getAgentPeerMessages as (identity: object, installation: string) => Promise<unknown>)({ userId: "owner", organizationId: "org" }, "installation"), /could not be loaded/);
});

test("notebook endpoint distinguishes failed lookup, missing files, and empty content", async () => {
  const agentId = "10000000-0000-4000-8000-000000000001";
  for (const fixture of [
    { error: { message: "offline" }, notebooks: [], status: 502 },
    { error: null, notebooks: [], status: 404 },
    { error: null, notebooks: [{ name: "notes.md", content: "" }], status: 200 },
  ]) {
    const query = { select() { return query; }, eq() { return query; }, maybeSingle: async () => ({ data: { profile: "researcher" }, error: fixture.error }) };
    const { GET } = await moduleAt("../../app/api/agents/[agentId]/notebooks/route.ts", {
      "next/server": { NextResponse: { json: (body: unknown, options?: { status: number }) => new Response(JSON.stringify(body), { status: options?.status ?? 200 }) } },
      "@/lib/hermes/dashboard-identity": { DashboardAuthError: class extends Error {}, requireDashboardIdentity: async () => ({ userId: "owner", organizationId: "org" }) },
      "@/lib/supabase/server": { createClient: async () => ({ from: () => query }) },
      "@/lib/hermes/profile-notebooks": { readProfileNotebooks: async () => ({ ok: true, notebooks: fixture.notebooks }) },
    });
    const response = await (GET as (request: Request, context: { params: Promise<{ agentId: string }> }) => Promise<Response>)(new Request("http://localhost/notebooks?name=notes.md"), { params: Promise.resolve({ agentId }) });
    assert.equal(response.status, fixture.status);
    if (fixture.status === 200) assert.deepEqual(await response.json(), { name: "notes.md", content: "" });
  }
});


test("shared agent header preserves manager-only actions and grantee boundaries", async () => {
  const { SharedAgentView } = await moduleAt("../../components/shared-agent-view.tsx", {
    ...dependencies,
    "@/components/agent-avatar": { AgentAvatar: () => null },
    "@/components/shared-agent-tasks": { SharedAgentTasks: () => null },
    "lucide-react": Object.fromEntries(["ArrowLeft", "Activity", "LockKeyhole", "ScrollText", "Settings2", "UserRound"].map((name) => [name, "span"])),
  });
  const component = SharedAgentView as React.ComponentType<Record<string, unknown>>;
  const props = { agentId: "shared-agent", displayName: "Shared Researcher", description: "Research workspace", expiresAt: null, instructions: null, officeVisibility: "presence", ownerLabel: "Team owner", presence: null, role: "viewer", scope: "tasks", stats: null, tasks: null };
  const viewer = renderToStaticMarkup(React.createElement(component, { ...props, canManage: false }));
  assert.match(viewer, /data-workspace-header="standard"/);
  assert.match(viewer, /Shared Researcher/);
  assert.match(viewer, /Shared by Team owner/);
  assert.doesNotMatch(viewer, /Manage sharing|Edit description|href="\/agents\/shared-agent\/(memory|messages|notebooks)"/);
  const manager = renderToStaticMarkup(React.createElement(component, { ...props, canManage: true }));
  assert.match(manager, /href="\/agents\/shared-agent\/share"/);
  assert.doesNotMatch(manager, /Edit description/);
  const editor = renderToStaticMarkup(React.createElement(component, { ...props, canManage: true, canEditDescription: true }));
  assert.match(editor, /Edit description/);
});

test("multiple exact result sources with identical artifact IDs render independently", async () => {
 const {ScheduledResults}=await moduleAt("../../components/scheduled-results.tsx",dependencies);
 const source={runtimeId:"runtime",jobId:"job",profile:"default",skill:"researcher",runs:[{id:"same.md",at:null,localTime:"2026-09-09 09:00:00",kind:"response",body:"Default report",executionId:null}]};
 const html=renderToStaticMarkup(React.createElement(ScheduledResults as React.ComponentType<Record<string,unknown>>,{agentName:"Researcher",output:[{...source,jobName:"Default source"},{...source,profile:"research",jobName:"Research source",runs:[{...source.runs[0],body:"Research report"}]},{...source,jobId:"broken",jobName:"Unreadable source",runs:[],error:"Saved output could not be read"}]}));
 assert.match(html,/Default report/);assert.match(html,/Research report/);assert.match(html,/Unreadable source/);assert.match(html,/role="alert"/);
});
