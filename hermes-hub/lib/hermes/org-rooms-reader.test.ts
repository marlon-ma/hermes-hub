import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const identity = { userId: "owner", organizationId: "org" };

async function fixture(failed = false) {
  const filters: Array<[string, unknown]> = [];
  const history = Array.from({ length: 250 }, (_, i) => ({ id: String(i + 1), content: `Message ${i + 1}`, created_at: i + 1, updated_at: i + 1, role: "user", status: "complete" }));
  const client = { from(table: string) {
    let ascending = true;
    let limit = 1000;
    const result = () => ({ error: failed ? { message: "Database unavailable" } : null, data: failed ? null : table === "org_room_messages" ? [...history].sort((a, b) => ascending ? a.created_at - b.created_at : b.created_at - a.created_at).slice(0, limit) : [] });
    const query = {
      select() { return query; },
      eq(name: string, value: unknown) { filters.push([name, value]); return query; },
      is() { return query; },
      order(_name: string, options: { ascending: boolean }) { ascending = options.ascending; return query; },
      limit(count: number) { limit = count; return query; },
      maybeSingle() { return Promise.resolve({ ...result(), data: null }); },
      then(resolve: (value: ReturnType<typeof result>) => unknown) { return Promise.resolve(result()).then(resolve); },
    };
    return query;
  } };
  const source = await readFile(new URL("./org-rooms.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  const dependencies: Record<string, unknown> = {
    "server-only": {}, "node:crypto": { randomUUID }, "@/lib/redaction-patterns": {},
    "@/lib/hermes/preview": { previewMode: false }, "@/lib/supabase/server": { createClient: async () => client },
  };
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency ${name}`);
    return dependencies[name];
  }, exports);
  return { methods: exports, filters };
}

test("shared rooms distinguish failed reads from empty rooms or transcripts", async () => {
  const rooms = await fixture(true);
  for (const name of ["listOrgRooms", "getOrgRoom", "getOrgRoomMessages"]) {
    await assert.rejects(rooms.methods[name](identity, "room"), /could not be loaded/i);
  }
});

test("shared rooms read the latest 200 messages in conversation order and scope by organization", async () => {
  const rooms = await fixture();
  const messages = await rooms.methods.getOrgRoomMessages(identity, "room") as Array<{ id: string }>;
  assert.equal(messages.length, 200);
  assert.equal(messages[0].id, "51");
  assert.equal(messages.at(-1)?.id, "250");
  assert.ok(rooms.filters.some(([key, value]) => key === "organization_id" && value === "org"));
  assert.ok(rooms.filters.some(([key, value]) => key === "room_id" && value === "room"));
});
