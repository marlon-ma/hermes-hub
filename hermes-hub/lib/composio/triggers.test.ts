// Tests for opt-in personal Composio trigger automations (plan Task 12). All
// handlers run against fake client/store/rail objects — no network, no real
// Supabase, no real secrets. The cross-user cases are the point: forged
// webhook claims and foreign row ids must be provably inert, with nothing
// enqueued to any runtime.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import type { TriggerInstanceSummary } from "./client.ts";
import type {
  EnabledComposioConfig,
  PersonalComposioAccountRecord,
  PersonalComposioAccountStore,
  PersonalComposioAccountUpsert,
} from "./connect.ts";
import { derivePersonalComposioUserId } from "./identity.ts";
import type { ToolPolicyEntry } from "./policy.ts";
import {
  companionTriggerName,
  createReplayGuard,
  createTriggerRateLimiter,
  handleComposioWebhook,
  handleTriggerCreate,
  handleTriggerDelete,
  handleTriggerPatch,
  handleTriggersList,
  MAX_EVENT_BYTES,
  minimizeEventPayload,
  TRIGGER_EVENTS_PER_HOUR,
  TRIGGER_RECIPES,
  validateRecipes,
  verifyWebhookSignature,
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
} from "./triggers.ts";
import type {
  PersonalComposioTriggerInsert,
  PersonalComposioTriggerRecord,
  PersonalComposioTriggerStore,
  PersonalTriggerRail,
  TriggerComposioClient,
  TriggerHandlerDeps,
  TriggerRecipe,
  WebhookAccountRecord,
  WebhookHandlerDeps,
} from "./triggers.ts";

const SALT = "unit-test-salt-0123456789-0123456789-0123456789";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const ORG = "99999999-9999-4999-8999-999999999999";
const RT_A = "33333333-3333-4333-8333-333333333333";
const RT_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACCOUNT_ROW_A = "44444444-4444-4444-8444-444444444444";
const ACCOUNT_ROW_B = "55555555-5555-4555-8555-555555555555";
const TRIGGER_ROW_A = "66666666-6666-4666-8666-666666666666";
const TRIGGER_ROW_B = "77777777-7777-4777-8777-777777777777";
const RAIL_ROW_A = "88888888-8888-4888-8888-888888888888";
const DERIVED_A = derivePersonalComposioUserId(SALT, USER_A);
const NOW_MS = Date.UTC(2026, 7, 24, 12, 0, 0);
const SECRET = "test-webhook-secret";

const CONFIG: EnabledComposioConfig = {
  enabled: true,
  apiKey: "test-api-key",
  idSalt: SALT,
  callbackOrigin: "https://hub.test",
  baseUrl: "https://backend.composio.dev",
};

const ISSUE_RECIPE = TRIGGER_RECIPES[0];

function accountRecord(
  overrides: Partial<PersonalComposioAccountRecord> = {},
): PersonalComposioAccountRecord {
  return {
    id: ACCOUNT_ROW_A,
    userId: USER_A,
    runtimeId: RT_A,
    toolkitSlug: "github",
    connectedAccountId: "ca_A",
    accountLabel: "work",
    providerAccountHint: null,
    status: "active",
    lastCheckedAt: null,
    createdAt: "2026-08-24T00:00:00Z",
    revokedAt: null,
    ...overrides,
  };
}

function triggerRecord(
  overrides: Partial<PersonalComposioTriggerRecord> = {},
): PersonalComposioTriggerRecord {
  return {
    id: TRIGGER_ROW_A,
    userId: USER_A,
    runtimeId: RT_A,
    connectedAccountId: "ca_A",
    toolkitSlug: "github",
    triggerSlug: ISSUE_RECIPE.triggerSlug,
    enabled: true,
    config: {
      recipe_key: ISSUE_RECIPE.key,
      local_account_id: ACCOUNT_ROW_A,
      composio_trigger_id: "ti_A",
      rail_trigger_id: RAIL_ROW_A,
      rail_trigger_name: "composio-github-issue-activity-abc123",
      settings: { owner: "hawala", repo: "hermes" },
    },
    composioTriggerId: "ti_A",
    lastEventAt: null,
    failureCount: 0,
    createdAt: "2026-08-24T01:00:00Z",
    ...overrides,
  };
}

class FakeAccountStore implements PersonalComposioAccountStore {
  accounts: PersonalComposioAccountRecord[] = [accountRecord()];
  async upsertOwnedAccount(row: PersonalComposioAccountUpsert): Promise<void> {
    void row;
  }
  async listOwnedAccounts(userId: string): Promise<PersonalComposioAccountRecord[]> {
    return this.accounts.filter((row) => row.userId === userId);
  }
  async getOwnedAccount(
    accountId: string,
    userId: string,
  ): Promise<PersonalComposioAccountRecord | null> {
    return (
      this.accounts.find((row) => row.id === accountId && row.userId === userId) ?? null
    );
  }
  async updateOwnedAccount(): Promise<void> {}
}

class FakeTriggerStore implements PersonalComposioTriggerStore {
  rows: PersonalComposioTriggerRecord[] = [];
  accounts: WebhookAccountRecord[] = [
    { id: ACCOUNT_ROW_A, userId: USER_A, runtimeId: RT_A, status: "active" },
  ];
  calls: string[] = [];
  updates: Array<{ triggerId: string; userId: string; patch: Record<string, unknown> }> = [];

  async insertTrigger(row: PersonalComposioTriggerInsert): Promise<PersonalComposioTriggerRecord> {
    this.calls.push("insertTrigger");
    const record: PersonalComposioTriggerRecord = {
      id: TRIGGER_ROW_A,
      userId: row.userId,
      runtimeId: row.runtimeId,
      connectedAccountId: row.connectedAccountId,
      toolkitSlug: row.toolkitSlug,
      triggerSlug: row.triggerSlug,
      enabled: row.enabled,
      config: row.config,
      composioTriggerId: row.composioTriggerId,
      lastEventAt: null,
      failureCount: 0,
      createdAt: "2026-08-24T02:00:00Z",
    };
    this.rows.push(record);
    return record;
  }
  async listOwnedTriggers(userId: string): Promise<PersonalComposioTriggerRecord[]> {
    return this.rows.filter((row) => row.userId === userId);
  }
  async getOwnedTrigger(
    triggerId: string,
    userId: string,
  ): Promise<PersonalComposioTriggerRecord | null> {
    return this.rows.find((row) => row.id === triggerId && row.userId === userId) ?? null;
  }
  async updateOwnedTrigger(
    triggerId: string,
    userId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    this.updates.push({ triggerId, userId, patch });
  }
  async deleteOwnedTrigger(triggerId: string, userId: string): Promise<void> {
    this.calls.push(`deleteOwnedTrigger:${triggerId}`);
    this.rows = this.rows.filter((row) => !(row.id === triggerId && row.userId === userId));
  }
  async findByComposioTriggerId(
    composioTriggerId: string,
  ): Promise<PersonalComposioTriggerRecord | null> {
    return (
      this.rows.find((row) => row.config.composio_trigger_id === composioTriggerId) ?? null
    );
  }
  async findBySlugAndAccount(
    triggerSlug: string,
    connectedAccountId: string,
  ): Promise<PersonalComposioTriggerRecord | null> {
    return (
      this.rows.find(
        (row) =>
          row.triggerSlug === triggerSlug && row.connectedAccountId === connectedAccountId,
      ) ?? null
    );
  }
  async getAccountByConnectedAccountId(
    connectedAccountId: string,
  ): Promise<WebhookAccountRecord | null> {
    return this.accounts.find((row) => accountKeyOf(row) === connectedAccountId) ?? null;
  }
}

// FakeTriggerStore.accounts rows are keyed by LOCAL row id; this side table
// maps them to the Composio connected-account ids the webhook resolves by.
const CONNECTED_OF = new Map<string, string>([
  [ACCOUNT_ROW_A, "ca_A"],
  [ACCOUNT_ROW_B, "ca_B"],
]);
function accountKeyOf(account: WebhookAccountRecord): string {
  return CONNECTED_OF.get(account.id) ?? account.id;
}

class FakeClient implements TriggerComposioClient {
  calls: Array<{ method: string; args: unknown }> = [];
  createResult = { triggerId: "ti_A" };
  listResult: TriggerInstanceSummary[] = [
    { id: "ti_A", triggerSlug: ISSUE_RECIPE.triggerSlug, connectedAccountId: "ca_A" },
  ];
  async createTrigger(input: {
    userId: string;
    triggerSlug: string;
    connectedAccountId: string;
    triggerConfig: Record<string, unknown>;
  }): Promise<{ triggerId: string }> {
    this.calls.push({ method: "createTrigger", args: input });
    return this.createResult;
  }
  async listTriggers(userId: string): Promise<TriggerInstanceSummary[]> {
    this.calls.push({ method: "listTriggers", args: userId });
    return this.listResult;
  }
  async deleteTrigger(triggerId: string): Promise<void> {
    this.calls.push({ method: "deleteTrigger", args: triggerId });
  }
}

class FakeRail implements PersonalTriggerRail {
  calls: Array<{ method: string; args: unknown }> = [];
  enqueueError: Error | null = null;
  async provisionAutomation(input: {
    userId: string;
    organizationId: string;
    name: string;
    instruction: string;
  }): Promise<{ railTriggerId: string }> {
    this.calls.push({ method: "provisionAutomation", args: input });
    return { railTriggerId: RAIL_ROW_A };
  }
  async removeAutomation(input: {
    railTriggerId: string;
    railTriggerName: string;
    userId: string;
    organizationId: string;
  }): Promise<void> {
    this.calls.push({ method: "removeAutomation", args: input });
  }
  async enqueueEvent(input: {
    railTriggerId: string;
    runtimeId: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (this.enqueueError !== null) throw this.enqueueError;
    this.calls.push({ method: "enqueueEvent", args: input });
  }
}

interface HandlerFixture {
  deps: TriggerHandlerDeps;
  client: FakeClient;
  rail: FakeRail;
  accountStore: FakeAccountStore;
  triggerStore: FakeTriggerStore;
}

function makeDeps(overrides: Partial<TriggerHandlerDeps> = {}): HandlerFixture {
  const client = new FakeClient();
  const rail = new FakeRail();
  const accountStore = new FakeAccountStore();
  const triggerStore = new FakeTriggerStore();
  const deps: TriggerHandlerDeps = {
    requireIdentity: async () => ({ userId: USER_A, organizationId: ORG }),
    getConfig: () => CONFIG,
    resolveRuntimeId: async () => RT_A,
    createClient: () => client,
    createAccountStore: () => accountStore,
    createTriggerStore: () => triggerStore,
    createRail: () => rail,
    now: () => NOW_MS,
    nonce: () => "abc123",
    ...overrides,
  };
  return { deps, client, rail, accountStore, triggerStore };
}

// ---- Recipe registry validation ------------------------------------------

test("the seeded recipe registry validates against the policy catalog", () => {
  validateRecipes();
  assert.ok(TRIGGER_RECIPES.length >= 2);
});

test("validateRecipes rejects a toolkit that is not in the policy catalog", () => {
  const recipe: TriggerRecipe = {
    ...ISSUE_RECIPE,
    key: "dropbox-new-file",
    toolkit: "dropbox",
  };
  assert.throws(() => validateRecipes([recipe]), /not non-blocked in the policy catalog/);
});

test("validateRecipes rejects a blocked-only toolkit", () => {
  const blockedCatalog: ToolPolicyEntry[] = [
    {
      toolkit: "github",
      tool: "GITHUB_GET_A_REPOSITORY",
      version: "v1",
      decision: "blocked",
      maxOutputBytes: 1024,
    },
  ];
  assert.throws(
    () => validateRecipes([ISSUE_RECIPE], blockedCatalog),
    /not non-blocked in the policy catalog/,
  );
});

test("validateRecipes rejects trigger slugs outside the reviewed allowlist", () => {
  const recipe: TriggerRecipe = {
    ...ISSUE_RECIPE,
    key: "github-everything",
    triggerSlug: "GITHUB_STAR_ADDED_EVENT",
  };
  assert.throws(() => validateRecipes([recipe]), /not in the reviewed allowlist/);
});

test("validateRecipes rejects field paths that could carry bodies or emails", () => {
  for (const field of ["issue.body", "sender.email", "comment.text"]) {
    const recipe: TriggerRecipe = {
      ...ISSUE_RECIPE,
      key: "github-bulk",
      fields: [field],
    };
    assert.throws(() => validateRecipes([recipe]), /forbidden/);
  }
});

test("validateRecipes rejects duplicate keys and empty allowlists", () => {
  assert.throws(() => validateRecipes([ISSUE_RECIPE, ISSUE_RECIPE]), /duplicate key/);
  assert.throws(
    () => validateRecipes([{ ...ISSUE_RECIPE, fields: [] }]),
    /must not be empty/,
  );
});

// ---- Signature verification ----------------------------------------------

function standardHeaders(rawBody: string, opts: {
  id?: string;
  timestampSeconds?: number;
  secret?: string;
} = {}): Record<string, string> {
  const id = opts.id ?? "msg_1";
  const timestamp = String(opts.timestampSeconds ?? Math.floor(NOW_MS / 1000));
  const signature = createHmac("sha256", opts.secret ?? SECRET)
    .update(`${id}.${timestamp}.${rawBody}`, "utf8")
    .digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
  };
}

test("verifyWebhookSignature accepts a valid standard-webhooks triplet", () => {
  const body = JSON.stringify({ hello: "world" });
  const result = verifyWebhookSignature(body, standardHeaders(body), SECRET, NOW_MS);
  assert.deepEqual(result, { ok: true, headerEventId: "msg_1" });
});

test("verifyWebhookSignature rejects a wrong-secret signature", () => {
  const body = "{}";
  const headers = standardHeaders(body, { secret: "some-other-secret" });
  const result = verifyWebhookSignature(body, headers, SECRET, NOW_MS);
  assert.deepEqual(result, { ok: false, reason: "bad_signature" });
});

test("verifyWebhookSignature rejects a tampered body", () => {
  const body = JSON.stringify({ amount: 1 });
  const headers = standardHeaders(body);
  const result = verifyWebhookSignature(
    JSON.stringify({ amount: 100 }),
    headers,
    SECRET,
    NOW_MS,
  );
  assert.deepEqual(result, { ok: false, reason: "bad_signature" });
});

test("verifyWebhookSignature rejects timestamps outside the tolerance", () => {
  const body = "{}";
  const staleSeconds =
    Math.floor(NOW_MS / 1000) - (WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS + 1);
  const headers = standardHeaders(body, { timestampSeconds: staleSeconds });
  const result = verifyWebhookSignature(body, headers, SECRET, NOW_MS);
  assert.deepEqual(result, { ok: false, reason: "timestamp_out_of_tolerance" });
});

test("verifyWebhookSignature accepts the plain hex fallback only when opted in", () => {
  const body = JSON.stringify({ ping: true });
  const hex = createHmac("sha256", SECRET).update(body, "utf8").digest("hex");
  // Default (production): the untimed fallback is rejected — no replayable path.
  const off = verifyWebhookSignature(body, { "x-composio-signature": hex }, SECRET, NOW_MS);
  assert.deepEqual(off, { ok: false, reason: "missing_signature" });
  // Opt-in (testing): accepted.
  const ok = verifyWebhookSignature(body, { "x-composio-signature": hex }, SECRET, NOW_MS, true);
  assert.deepEqual(ok, { ok: true, headerEventId: null });
  const bad = verifyWebhookSignature(
    body,
    { "x-composio-signature": hex.replace(/^./, "0").replace(/^0/, "f") },
    SECRET,
    NOW_MS,
    true,
  );
  assert.equal(bad.ok, false);
});

test("verifyWebhookSignature fails closed with no signature headers", () => {
  const result = verifyWebhookSignature("{}", { "content-type": "application/json" }, SECRET, NOW_MS);
  assert.deepEqual(result, { ok: false, reason: "missing_signature" });
});

// ---- Replay guard and rate limiter ---------------------------------------

test("replay guard rejects a repeated event id within the TTL", () => {
  const guard = createReplayGuard();
  assert.equal(guard.check("evt_1", NOW_MS), false);
  assert.equal(guard.check("evt_1", NOW_MS + 1000), true);
  assert.equal(guard.check("evt_2", NOW_MS), false);
  // Beyond the 24h TTL the id is fresh again.
  assert.equal(guard.check("evt_1", NOW_MS + 25 * 60 * 60 * 1000), false);
});

test("rate limiter allows 60 events per hour per key, then refuses", () => {
  const limiter = createTriggerRateLimiter();
  for (let i = 0; i < TRIGGER_EVENTS_PER_HOUR; i += 1) {
    assert.equal(limiter.allow(TRIGGER_ROW_A, NOW_MS + i), true);
  }
  assert.equal(limiter.allow(TRIGGER_ROW_A, NOW_MS + 1000), false);
  // Other keys are unaffected; the window slides.
  assert.equal(limiter.allow(TRIGGER_ROW_B, NOW_MS + 1000), true);
  assert.equal(limiter.allow(TRIGGER_ROW_A, NOW_MS + 61 * 60 * 1000), true);
});

// ---- Minimization ---------------------------------------------------------

test("minimizeEventPayload strips everything outside the allowlist, including bulk fields", () => {
  // Live GITHUB_ISSUE_ADDED_EVENT payload shape (verified 2026-08-26): flat,
  // Composio-normalized. `description` carries the issue body and is NOT in
  // the recipe allowlist; extra provider fields must vanish too.
  const payload = {
    action: "opened",
    issue_id: 101,
    number: 7,
    title: "Fix the build",
    url: "https://github.com/hawala/hermes/issues/7",
    createdBy: "teammate",
    createdAt: "2026-08-24T02:15:15Z",
    description: "SECRET incident details that must never leave the provider",
    assignee_email: "admin@example.com",
    installation: { id: 12345, token: "ghs_secret" },
  };
  const minimized = minimizeEventPayload(payload, ISSUE_RECIPE.fields);
  assert.ok(minimized !== null);
  const serialized = JSON.stringify(minimized);
  assert.equal(minimized.title, "Fix the build");
  assert.equal(minimized.number, 7);
  assert.equal(minimized.createdBy, "teammate");
  assert.ok(!serialized.includes("SECRET incident details"));
  assert.ok(!serialized.includes("admin@example.com"));
  assert.ok(!serialized.includes("ghs_secret"));
  assert.ok(!serialized.includes("description"));
});

test("minimizeEventPayload refuses object leaves (no subtree smuggling)", () => {
  const minimized = minimizeEventPayload(
    { action: { nested: "object" }, sender: { login: "ok" } },
    ["action", "sender.login"],
  );
  assert.ok(minimized !== null);
  assert.equal("action" in minimized, false);
  assert.equal((minimized.sender as Record<string, unknown>).login, "ok");
});

test("minimizeEventPayload drops payloads above the 8KB post-minimization ceiling", () => {
  const payload = { issue: { title: "x".repeat(MAX_EVENT_BYTES + 1) } };
  assert.equal(minimizeEventPayload(payload, ["issue.title"]), null);
  assert.equal(minimizeEventPayload("not an object", ["issue.title"]), null);
});

// ---- Create ---------------------------------------------------------------

test("create: happy path returns 201, provisions the rail, and stores an enabled row", async () => {
  const { deps, client, rail, triggerStore } = makeDeps();
  const result = await handleTriggerCreate(deps, {
    recipeKey: ISSUE_RECIPE.key,
    accountId: ACCOUNT_ROW_A,
    config: { owner: "hawala", repo: "hermes" },
  });
  assert.equal(result.status, 201);
  const trigger = (result.body as Record<string, unknown>).trigger as Record<string, unknown>;
  assert.equal(trigger.recipeKey, ISSUE_RECIPE.key);
  assert.equal(trigger.toolkit, "github");
  assert.equal(trigger.accountId, ACCOUNT_ROW_A);
  assert.equal(trigger.accountLabel, "work");
  assert.equal(trigger.enabled, true);
  // The Composio call used the account row's connected id and the derived
  // opaque user, never browser input.
  const createCall = client.calls.find((call) => call.method === "createTrigger");
  assert.ok(createCall);
  const args = createCall.args as Record<string, unknown>;
  assert.equal(args.userId, DERIVED_A);
  assert.equal(args.connectedAccountId, "ca_A");
  assert.equal(args.triggerSlug, ISSUE_RECIPE.triggerSlug);
  // The live config schema requires owner/repo — they ride trigger_config.
  assert.deepEqual(args.triggerConfig, { owner: "hawala", repo: "hermes" });
  // Rail companion provisioned for the owner with a well-formed name.
  const provision = rail.calls.find((call) => call.method === "provisionAutomation");
  assert.ok(provision);
  const provisionArgs = provision.args as Record<string, unknown>;
  assert.equal(provisionArgs.userId, USER_A);
  assert.equal(provisionArgs.organizationId, ORG);
  assert.match(String(provisionArgs.name), /^[a-z0-9][a-z0-9-]{1,47}$/);
  // The stored row is enabled and carries the control-plane ids.
  assert.equal(triggerStore.rows.length, 1);
  assert.equal(triggerStore.rows[0].enabled, true);
  assert.equal(triggerStore.rows[0].config.composio_trigger_id, "ti_A");
  // The remote trigger-instance id is also persisted to its first-class column
  // (the handle offboarding deletes upstream).
  assert.equal(triggerStore.rows[0].composioTriggerId, "ti_A");
  assert.equal(triggerStore.rows[0].config.rail_trigger_id, RAIL_ROW_A);
});

test("create: a foreign or unknown accountId is a 404 with zero Composio calls", async () => {
  const { deps, client, rail, accountStore } = makeDeps();
  accountStore.accounts.push(
    accountRecord({ id: ACCOUNT_ROW_B, userId: USER_B, runtimeId: RT_B, connectedAccountId: "ca_B" }),
  );
  // User A names user B's local account row id.
  const foreign = await handleTriggerCreate(deps, {
    recipeKey: ISSUE_RECIPE.key,
    accountId: ACCOUNT_ROW_B,
  });
  assert.equal(foreign.status, 404);
  const unknown = await handleTriggerCreate(deps, {
    recipeKey: ISSUE_RECIPE.key,
    accountId: "not-a-uuid",
  });
  assert.equal(unknown.status, 404);
  assert.equal(client.calls.length, 0);
  assert.equal(rail.calls.length, 0);
});

test("create: an unknown recipe key is a 422 with no Composio call", async () => {
  const { deps, client } = makeDeps();
  const result = await handleTriggerCreate(deps, {
    recipeKey: "not-a-recipe",
    accountId: ACCOUNT_ROW_A,
  });
  assert.equal(result.status, 422);
  assert.equal(client.calls.length, 0);
});

test("create: a duplicate (user, account, recipe) is a 409 before any remote call", async () => {
  const { deps, client, rail, triggerStore } = makeDeps();
  triggerStore.rows.push(triggerRecord());
  const result = await handleTriggerCreate(deps, {
    recipeKey: ISSUE_RECIPE.key,
    accountId: ACCOUNT_ROW_A,
    config: { owner: "hawala", repo: "hermes" },
  });
  assert.equal(result.status, 409);
  assert.equal(client.calls.length, 0);
  assert.equal(rail.calls.length, 0);
});

test("create: unknown config keys are refused with 422", async () => {
  const { deps, client } = makeDeps();
  const result = await handleTriggerCreate(deps, {
    recipeKey: ISSUE_RECIPE.key,
    accountId: ACCOUNT_ROW_A,
    config: { exfiltrate_to: "https://evil.test" },
  });
  assert.equal(result.status, 422);
  assert.equal(client.calls.length, 0);
});

test("create: missing required config (owner/repo) is a 422 with no Composio call", async () => {
  // Verified 2026-08-26: the live GitHub webhook trigger config schema
  // requires owner + repo — refuse locally before any remote work.
  const { deps, client, rail } = makeDeps();
  for (const config of [undefined, { owner: "hawala" }, { owner: "hawala", repo: "  " }]) {
    const result = await handleTriggerCreate(deps, {
      recipeKey: ISSUE_RECIPE.key,
      accountId: ACCOUNT_ROW_A,
      ...(config !== undefined ? { config } : {}),
    });
    assert.equal(result.status, 422);
  }
  assert.equal(client.calls.length, 0);
  assert.equal(rail.calls.length, 0);
});

test("companionTriggerName always satisfies the rail name constraint", () => {
  for (const key of ["github-issue-activity", "a", "x".repeat(60)]) {
    const name = companionTriggerName(key, "AB-12cd34ef");
    assert.match(name, /^[a-z0-9][a-z0-9-]{1,47}$/);
    assert.ok(name.length <= 48);
    assert.ok(name.startsWith("composio-"));
  }
});

// ---- List -----------------------------------------------------------------

test("list: returns the recipe registry and only the caller's triggers", async () => {
  const { deps, triggerStore } = makeDeps();
  triggerStore.rows.push(
    triggerRecord(),
    triggerRecord({ id: TRIGGER_ROW_B, userId: USER_B, runtimeId: RT_B, connectedAccountId: "ca_B" }),
  );
  const result = await handleTriggersList(deps);
  assert.equal(result.status, 200);
  const body = result.body as Record<string, unknown>;
  const recipes = body.recipes as Array<Record<string, unknown>>;
  assert.equal(recipes.length, TRIGGER_RECIPES.length);
  assert.equal(recipes[0].requiresAccount, true);
  assert.ok(Array.isArray(recipes[0].fields));
  const triggers = body.triggers as Array<Record<string, unknown>>;
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].id, TRIGGER_ROW_A);
  assert.equal(triggers[0].accountId, ACCOUNT_ROW_A);
  // The Composio connected-account id never reaches the browser.
  assert.ok(!JSON.stringify(body).includes("ca_A"));
});

// ---- PATCH / DELETE -------------------------------------------------------

test("patch: a foreign triggerId is a 404 and mutates nothing", async () => {
  const { deps, triggerStore } = makeDeps();
  triggerStore.rows.push(
    triggerRecord({ id: TRIGGER_ROW_B, userId: USER_B, runtimeId: RT_B }),
  );
  const result = await handleTriggerPatch(deps, TRIGGER_ROW_B, { enabled: false });
  assert.equal(result.status, 404);
  assert.equal(triggerStore.updates.length, 0);
});

test("patch: toggles enabled for an owned trigger", async () => {
  const { deps, triggerStore } = makeDeps();
  triggerStore.rows.push(triggerRecord());
  const result = await handleTriggerPatch(deps, TRIGGER_ROW_A, { enabled: false });
  assert.equal(result.status, 200);
  const trigger = (result.body as Record<string, unknown>).trigger as Record<string, unknown>;
  assert.equal(trigger.enabled, false);
  assert.deepEqual(triggerStore.updates[0], {
    triggerId: TRIGGER_ROW_A,
    userId: USER_A,
    patch: { enabled: false },
  });
  const invalid = await handleTriggerPatch(deps, TRIGGER_ROW_A, { enabled: "yes" });
  assert.equal(invalid.status, 400);
});

test("delete: a foreign triggerId is a 404 with zero Composio calls", async () => {
  const { deps, client, triggerStore } = makeDeps();
  triggerStore.rows.push(
    triggerRecord({ id: TRIGGER_ROW_B, userId: USER_B, runtimeId: RT_B }),
  );
  const result = await handleTriggerDelete(deps, TRIGGER_ROW_B);
  assert.equal(result.status, 404);
  assert.equal(client.calls.length, 0);
  assert.equal(triggerStore.rows.length, 1);
});

test("delete: verifies remote ownership, removes remote, then local", async () => {
  const { deps, client, triggerStore } = makeDeps();
  triggerStore.rows.push(triggerRecord());
  const result = await handleTriggerDelete(deps, TRIGGER_ROW_A);
  assert.equal(result.status, 204);
  assert.equal(result.body, null);
  // Ownership listing precedes the remote delete, which precedes the local
  // delete.
  assert.deepEqual(
    client.calls.map((call) => call.method),
    ["listTriggers", "deleteTrigger"],
  );
  assert.equal(client.calls[1].args, "ti_A");
  assert.equal(triggerStore.rows.length, 0);
  assert.deepEqual(triggerStore.calls, [`deleteOwnedTrigger:${TRIGGER_ROW_A}`]);
});

test("delete: never deletes a remote instance the derived user does not own", async () => {
  const { deps, client, triggerStore } = makeDeps();
  triggerStore.rows.push(triggerRecord());
  // Composio's listing for this user does NOT contain ti_A (e.g. a stale or
  // forged config value pointing at someone else's instance).
  client.listResult = [];
  const result = await handleTriggerDelete(deps, TRIGGER_ROW_A);
  assert.equal(result.status, 204);
  assert.deepEqual(client.calls.map((call) => call.method), ["listTriggers"]);
  assert.equal(triggerStore.rows.length, 0);
});

// ---- Webhook --------------------------------------------------------------

interface WebhookFixture {
  deps: WebhookHandlerDeps;
  rail: FakeRail;
  store: FakeTriggerStore;
  audits: Array<{ outcome: string; reason: string }>;
}

function makeWebhookDeps(overrides: Partial<WebhookHandlerDeps> = {}): WebhookFixture {
  const rail = new FakeRail();
  const store = new FakeTriggerStore();
  store.rows.push(triggerRecord());
  const audits: Array<{ outcome: string; reason: string }> = [];
  const deps: WebhookHandlerDeps = {
    getConfig: () => CONFIG,
    webhookSecret: SECRET,
    createTriggerStore: () => store,
    createRail: () => rail,
    replayGuard: createReplayGuard(),
    rateLimiter: createTriggerRateLimiter(),
    audit: (event) => audits.push({ outcome: event.outcome, reason: event.reason }),
    now: () => NOW_MS,
    ...overrides,
  };
  return { deps, rail, store, audits };
}

function signedEvent(overrides: Record<string, unknown> = {}, id = "evt_1"): {
  rawBody: string;
  headers: Record<string, string>;
} {
  // V3 envelope (verified 2026-08-26): top-level id/type/metadata/data, with
  // `data` carrying the flat Composio-normalized trigger payload.
  const body = {
    id,
    type: "composio.trigger.message",
    metadata: {
      trigger_id: "ti_A",
      trigger_slug: ISSUE_RECIPE.triggerSlug,
      connected_account_id: "ca_A",
    },
    data: {
      action: "opened",
      issue_id: 101,
      number: 7,
      title: "Fix the build",
      url: "https://github.com/hawala/hermes/issues/7",
      createdBy: "teammate",
      createdAt: "2026-08-24T02:15:15Z",
      description: "bulk content that must be stripped",
    },
    timestamp: "2026-08-24T12:00:00Z",
    ...overrides,
  };
  const rawBody = JSON.stringify(body);
  return { rawBody, headers: standardHeaders(rawBody, { id: `whid_${id}` }) };
}

test("webhook: a valid signed event is minimized and enqueued to the owner's runtime only", async () => {
  const { deps, rail, store, audits } = makeWebhookDeps();
  const { rawBody, headers } = signedEvent();
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.deepEqual(result.body, { status: "accepted" });
  assert.equal(rail.calls.length, 1);
  const enqueue = rail.calls[0].args as Record<string, unknown>;
  assert.equal(enqueue.railTriggerId, RAIL_ROW_A);
  assert.equal(enqueue.runtimeId, RT_A);
  const payload = enqueue.payload as Record<string, unknown>;
  assert.equal(payload.source, "composio");
  assert.equal(payload.recipe, ISSUE_RECIPE.key);
  const serialized = JSON.stringify(payload);
  assert.ok(serialized.includes("Fix the build"));
  assert.ok(!serialized.includes("bulk content"));
  // last_event_at + row-level dedupe id are recorded.
  const patch = store.updates[0].patch as Record<string, unknown>;
  assert.equal(typeof patch.last_event_at, "string");
  assert.equal((patch.config as Record<string, unknown>).last_event_id, "evt_1");
  assert.deepEqual(audits[0], { outcome: "delivered", reason: "ok" });
});

test("webhook: an invalid signature is a 401 and nothing is enqueued", async () => {
  const { deps, rail } = makeWebhookDeps();
  const { rawBody } = signedEvent();
  const headers = standardHeaders(rawBody, { secret: "some-other-secret" });
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 401);
  assert.equal(rail.calls.length, 0);
});

test("webhook: an expired timestamp is a 401 and nothing is enqueued", async () => {
  const { deps, rail } = makeWebhookDeps();
  const { rawBody } = signedEvent();
  const headers = standardHeaders(rawBody, {
    timestampSeconds: Math.floor(NOW_MS / 1000) - 3600,
  });
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 401);
  assert.equal(rail.calls.length, 0);
});

test("webhook: a replayed event id is dropped with 202 and enqueued exactly once", async () => {
  const { deps, rail, audits } = makeWebhookDeps();
  const { rawBody, headers } = signedEvent();
  const first = await handleComposioWebhook(deps, rawBody, headers);
  const second = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(rail.calls.length, 1);
  assert.deepEqual(audits[1], { outcome: "dropped", reason: "replayed_event" });
});

test("webhook: forged claims (user A's trigger id, user B's account) are dropped", async () => {
  const { deps, rail, store, audits } = makeWebhookDeps();
  store.accounts.push({ id: ACCOUNT_ROW_B, userId: USER_B, runtimeId: RT_B, status: "active" });
  const { rawBody, headers } = signedEvent({
    metadata: {
      trigger_id: "ti_A", // resolves to user A's row...
      trigger_slug: ISSUE_RECIPE.triggerSlug,
      connected_account_id: "ca_B", // ...but claims user B's account
    },
  });
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.deepEqual(result.body, { status: "accepted" });
  assert.equal(rail.calls.length, 0);
  assert.deepEqual(audits[0], { outcome: "dropped", reason: "claim_mismatch" });
});

test("webhook: a trigger row whose account now belongs to a different user is dropped", async () => {
  const { deps, rail, audits, store } = makeWebhookDeps();
  // The account authority row says ca_A belongs to user B — ownership drift
  // must kill delivery even though the trigger row exists.
  store.accounts = [{ id: ACCOUNT_ROW_A, userId: USER_B, runtimeId: RT_B, status: "active" }];
  const { rawBody, headers } = signedEvent();
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.equal(rail.calls.length, 0);
  assert.deepEqual(audits[0], { outcome: "dropped", reason: "account_unavailable" });
});

test("webhook: a revoked account drops the event", async () => {
  const { deps, rail, store, audits } = makeWebhookDeps();
  store.accounts = [{ id: ACCOUNT_ROW_A, userId: USER_A, runtimeId: RT_A, status: "revoked" }];
  const { rawBody, headers } = signedEvent();
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.equal(rail.calls.length, 0);
  assert.deepEqual(audits[0], { outcome: "dropped", reason: "account_unavailable" });
});

test("webhook: a disabled trigger drops the event", async () => {
  const { deps, rail, store, audits } = makeWebhookDeps();
  store.rows = [triggerRecord({ enabled: false })];
  const { rawBody, headers } = signedEvent();
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.equal(rail.calls.length, 0);
  assert.deepEqual(audits[0], { outcome: "dropped", reason: "trigger_disabled" });
});

test("webhook: an unknown trigger slug/id resolves no row and is dropped without detail", async () => {
  const { deps, rail, audits } = makeWebhookDeps();
  const { rawBody, headers } = signedEvent({
    metadata: {
      trigger_id: "ti_unknown",
      trigger_slug: "GITHUB_UNREVIEWED_EVENT",
      connected_account_id: "ca_A",
    },
  });
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.deepEqual(result.body, { status: "accepted" });
  assert.equal(rail.calls.length, 0);
  assert.deepEqual(audits[0], { outcome: "dropped", reason: "unknown_trigger" });
});

test("webhook: an oversized payload is dropped after minimization and counted as a failure", async () => {
  const { deps, rail, store } = makeWebhookDeps();
  const { rawBody, headers } = signedEvent({
    data: {
      action: "opened",
      title: "x".repeat(MAX_EVENT_BYTES + 100),
    },
  });
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.equal(rail.calls.length, 0);
  assert.deepEqual(store.updates[0].patch, { failure_count: 1 });
});

test("webhook: the per-trigger hourly rate limit drops excess events", async () => {
  const { deps, rail, store, audits } = makeWebhookDeps({
    rateLimiter: { allow: () => false },
  });
  const { rawBody, headers } = signedEvent();
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.equal(rail.calls.length, 0);
  assert.deepEqual(audits[0], { outcome: "dropped", reason: "rate_limited" });
  assert.deepEqual(store.updates[0].patch, { failure_count: 1 });
});

test("webhook: an enqueue failure never surfaces detail and records the failure", async () => {
  const { deps, rail, store } = makeWebhookDeps();
  rail.enqueueError = new Error("supabase down");
  const { rawBody, headers } = signedEvent();
  const result = await handleComposioWebhook(deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.deepEqual(result.body, { status: "accepted" });
  assert.deepEqual(store.updates[0].patch, { failure_count: 1 });
});

test("webhook: row-level last_event_id dedupe drops duplicates across guard resets", async () => {
  const store = new FakeTriggerStore();
  store.rows.push(
    triggerRecord({
      config: { ...triggerRecord().config, last_event_id: "evt_1" },
    }),
  );
  // A fresh replay guard simulates a process restart — only the row-level
  // dedupe can catch the duplicate now.
  const fixture = makeWebhookDeps({ createTriggerStore: () => store });
  const { rawBody, headers } = signedEvent();
  const result = await handleComposioWebhook(fixture.deps, rawBody, headers);
  assert.equal(result.status, 202);
  assert.equal(fixture.rail.calls.length, 0);
  assert.deepEqual(fixture.audits[0], { outcome: "dropped", reason: "duplicate_event" });
});

test("webhook: disabled platform flag 404s and a missing secret 503s", async () => {
  const disabled = makeWebhookDeps({ getConfig: () => ({ enabled: false }) });
  const { rawBody, headers } = signedEvent();
  assert.equal((await handleComposioWebhook(disabled.deps, rawBody, headers)).status, 404);
  const unconfigured = makeWebhookDeps({ webhookSecret: null });
  assert.equal((await handleComposioWebhook(unconfigured.deps, rawBody, headers)).status, 503);
  assert.equal(disabled.rail.calls.length + unconfigured.rail.calls.length, 0);
});
