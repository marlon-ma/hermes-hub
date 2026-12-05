import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const ORGANIZATION = "10000000-0000-4000-8000-000000000001";
const ACTOR = "20000000-0000-4000-8000-000000000001";
const TARGET = "20000000-0000-4000-8000-000000000002";
const FOREIGN = "20000000-0000-4000-8000-000000000003";
const RUNTIME = "30000000-0000-4000-8000-000000000001";

type Person = {
  user_id: string;
  email: string;
  role: string;
  membership_status: string;
  offboarding_status: string | null;
};

const people: Person[] = [
  { user_id: ACTOR, email: "operator@example.com", role: "admin", membership_status: "active", offboarding_status: null },
  { user_id: TARGET, email: "employee@example.com", role: "employee", membership_status: "active", offboarding_status: null },
];

const source = await readFile(new URL("../../app/api/company-settings/offboard/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

/** Execute the actual route, replacing only framework/auth/database/provider IO.
 * This catches side effects before authorization, including the call order.
 */
function fixture(options: { people?: Person[]; readError?: string; enqueueError?: string } = {}) {
  const calls: string[] = [];
  const filters: Array<[string, unknown]> = [];
  const supabase = {
    async rpc(name: string, args: Record<string, unknown>) {
      calls.push(name);
      if (name === "list_company_people") {
        assert.equal(args.target_organization_id, ORGANIZATION);
        return { data: options.people ?? people, error: options.readError ? { message: options.readError } : null };
      }
      assert.equal(name, "request_personal_offboarding");
      return { data: options.enqueueError ? null : "offboarding-id", error: options.enqueueError ? { message: options.enqueueError } : null };
    },
  };
  const query = {
    select() { return query; },
    eq(name: string, value: unknown) { filters.push([name, value]); return query; },
    async maybeSingle() { return { data: { runtime_id: RUNTIME }, error: null }; },
  };
  class AuthError extends Error {
    status: number;
    constructor(message: string, status = 401) { super(message); this.status = status; }
  }
  const modules: Record<string, unknown> = {
    "next/server": { NextResponse: Response },
    "@/lib/hermes/company-brain-access": { requireCompanyBrainOperator: async () => ({ userId: ACTOR, organizationId: ORGANIZATION }) },
    "@/lib/hermes/dashboard-identity": { DashboardAuthError: AuthError },
    "@/lib/supabase/server": { createClient: async () => supabase },
    "@/lib/supabase/admin": { createAdminClient: () => { calls.push("admin"); return { from: () => query }; } },
    "@/lib/composio/client": { PersonalComposioClient: class {} },
    "@/lib/composio/config": { getPersonalComposioConfig: () => ({ enabled: true, idSalt: "test-salt", apiKey: "test-key", baseUrl: "https://example.invalid" }) },
    "@/lib/composio/identity": { derivePersonalComposioUserId: () => "derived-test-user" },
    "@/lib/composio/transport": { createComposioTransport: () => ({}) },
    "@/lib/composio/offboarding-store": { createSupabaseComposioOffboardingStore: () => ({ store: {}, client: {} }) },
    "@/lib/composio/offboarding": { offboardPersonalComposio: async () => { calls.push("revoke"); return { complete: true }; } },
  };
  const exports: { POST?: (request: Request) => Promise<Response> } = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in modules, `Unexpected route dependency: ${name}`);
    return modules[name];
  }, exports);
  return {
    calls,
    filters,
    post: (body: Record<string, unknown>) => exports.POST!(new Request("https://hub.example/api/company-settings/offboard", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })),
  };
}

for (const example of [
  { name: "a target outside the operator's organization", userId: FOREIGN, confirmEmail: "foreign@example.com", status: 403 },
  { name: "an incorrect email confirmation", userId: TARGET, confirmEmail: "wrong@example.com", status: 400 },
  { name: "self offboarding", userId: ACTOR, confirmEmail: "operator@example.com", status: 409 },
  { name: "the last active admin", userId: TARGET, confirmEmail: "employee@example.com", status: 409,
    people: people.map((person) => ({ ...person, role: person.user_id === TARGET ? "admin" : "employee" })) },
  { name: "an already pending offboarding", userId: TARGET, confirmEmail: "employee@example.com", status: 409,
    people: people.map((person) => person.user_id === TARGET ? { ...person, offboarding_status: "pending" } : person) },
  { name: "a revoked membership", userId: TARGET, confirmEmail: "employee@example.com", status: 409,
    people: people.map((person) => person.user_id === TARGET ? { ...person, membership_status: "revoked" } : person) },
]) {
  test(`rejects ${example.name} before any connector mutation`, async () => {
    const app = fixture({ people: example.people });
    const response = await app.post({ userId: example.userId, confirmEmail: example.confirmEmail });
    assert.equal(response.status, example.status);
    assert.deepEqual(app.calls, ["list_company_people"]);
  });
}

test("fails closed when the authorized people lookup fails", async () => {
  const app = fixture({ readError: "unavailable" });
  const response = await app.post({ userId: TARGET, confirmEmail: "employee@example.com" });
  assert.equal(response.status, 502);
  assert.deepEqual(app.calls, ["list_company_people"]);
});

test("valid requests check scope before revocation and enqueue only afterwards", async () => {
  const app = fixture();
  const response = await app.post({ userId: TARGET, confirmEmail: " EMPLOYEE@example.com " });
  assert.equal(response.status, 202);
  assert.deepEqual(app.calls, ["list_company_people", "admin", "revoke", "request_personal_offboarding"]);
  assert.ok(app.filters.some(([name, value]) => name === "organization_id" && value === ORGANIZATION));
  assert.ok(app.filters.some(([name, value]) => name === "user_id" && value === TARGET));
});

test("the final database authorization failure is not reported as success", async () => {
  const app = fixture({ enqueueError: "Company Brain operator access is required." });
  const response = await app.post({ userId: TARGET, confirmEmail: "employee@example.com" });
  assert.equal(response.status, 403);
  assert.deepEqual(app.calls, ["list_company_people", "admin", "revoke", "request_personal_offboarding"]);
});
