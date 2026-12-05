import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import { loadUiPrimitives } from "./ui-primitives-for-tests.ts";

type Result = { data: unknown; error?: { message: string } | null };
const item = { id: "10000000-0000-4000-8000-000000000001", release_id: "release", candidate_id: "candidate", item_kind: "instruction", title: "Useful knowledge", content: "Approved content" };
const release = { id: "release", version: 1, title: "Release", status: "active", manifest: {}, approved_at: null };

async function moduleAt(path: string, dependencies: Record<string, unknown>) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

const ui = await loadUiPrimitives(moduleAt);

function fixture(results: Record<string, Result>) {
  const reads: string[] = [];
  const client = { from(table: string) {
    reads.push(table);
    const query = {
      select() { return query; }, eq() { return query; }, order() { return query; },
      maybeSingle() { return Promise.resolve(results[table]); },
      then(resolve: (value: Result) => unknown) { return Promise.resolve(results[table]).then(resolve); },
    };
    return query;
  } };
  return { reads, dependencies: {
    "@/components/ui": ui,
    "server-only": {},
    "react/jsx-runtime": jsx,
    "lucide-react": { ArrowLeft: "span", BookOpenCheck: "span", MessageCircleQuestion: "span" },
    "next/link": { default: "a" },
    "next/server": { connection: async () => undefined },
    "@/components/chat-markdown": { ChatMarkdown: "article" },
    "@/components/knowledge-library": {
      KnowledgeLibrary: "div",
      // Model the actual server/client boundary: calling a client function on
      // the server fails, while rendering its component reference is allowed.
      kindIcon() { throw new Error("Cannot call a client function from the server"); },
    },
    "@/components/knowledge-kind-icon": { KnowledgeKindIcon: "span" },
    "@/components/manage-workspace.module.css": { default: {} },
    "@/components/workspace-page": { WorkspacePageHeader: "header" },
    "@/lib/hermes/brain-freshness": { manifestEntries: () => [], reviewByDate: () => null, reviewDueByCandidate: () => new Map() },
    "@/lib/hermes/dashboard-identity": { requireDashboardIdentity: async () => ({ userId: "owner", organizationId: "org" }) },
    "@/lib/hermes/preview": { previewMode: false },
    "@/lib/hermes/preview-fixtures": {},
    "@/lib/supabase/server": { createClient: async () => client },
  } };
}

test("knowledge detail renders approved content without invoking a client-only function", async () => {
  const app = fixture({ company_brain_release_items: { data: item }, company_brain_releases: { data: release } });
  const page = await moduleAt("../../app/(hub)/knowledge/[itemId]/page.tsx", app.dependencies);
  assert.ok(await page.default({ params: Promise.resolve({ itemId: item.id }) }));
});

test("knowledge detail distinguishes read failures from unavailable or retired items", async () => {
  for (const table of ["company_brain_release_items", "company_brain_releases"]) {
    const app = fixture({ company_brain_release_items: { data: item }, company_brain_releases: { data: release }, [table]: { data: null, error: { message: "offline" } } });
    const page = await moduleAt("../../app/(hub)/knowledge/[itemId]/page.tsx", app.dependencies);
    await assert.rejects(page.default({ params: Promise.resolve({ itemId: item.id }) }), /could not be loaded/i);
  }
  const app = fixture({ company_brain_release_items: { data: null } });
  const page = await moduleAt("../../app/(hub)/knowledge/[itemId]/page.tsx", app.dependencies);
  assert.ok(await page.default({ params: Promise.resolve({ itemId: item.id }) }));
  assert.deepEqual(app.reads, ["company_brain_release_items"]);
});

test("knowledge library read failures cannot masquerade as an empty release", async () => {
  for (const table of ["company_brain_releases", "company_brain_release_items"]) {
    const app = fixture({ company_brain_releases: { data: release }, company_brain_release_items: { data: [] }, [table]: { data: null, error: { message: "offline" } } });
    const page = await moduleAt("../../app/(hub)/knowledge/page.tsx", app.dependencies);
    await assert.rejects(page.default(), /could not be loaded/i);
  }
});

test("shared project reads distinguish unavailable grants from failed or incomplete transcripts", async () => {
  const project = { id: item.id, title: "Shared", message_count: 1, owner_label: "Owner", source_workspace_mode: "personal" };
  for (const table of ["shared_projects", "shared_project_messages"]) {
    const app = fixture({ shared_projects: { data: project }, shared_project_messages: { data: [] }, [table]: { data: null, error: { message: "offline" } } });
    const sharedProjects = await moduleAt("./shared-projects.ts", app.dependencies);
    await assert.rejects(sharedProjects.getSharedProject(item.id), /could not be loaded/i);
  }
  const absent = fixture({ shared_projects: { data: null } });
  assert.equal(await (await moduleAt("./shared-projects.ts", absent.dependencies)).getSharedProject(item.id), null);
  assert.deepEqual(absent.reads, ["shared_projects"]);
  const present = fixture({ shared_projects: { data: project }, shared_project_messages: { data: [{ position: 0, role: "assistant", content: "Complete content" }] } });
  const result = await (await moduleAt("./shared-projects.ts", present.dependencies)).getSharedProject(item.id) as { messages: { content: string }[] };
  assert.equal(result.messages[0].content, "Complete content");
});
