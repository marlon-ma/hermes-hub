// Tests for the callback-verified Connect Link flow (plan Task 6). All
// handlers run against fake api/client/store objects — no network, no real
// Supabase, no real Composio key. The cross-user cases are the point: every
// boundary must prove user A's connections are unreachable via user B.

import assert from "node:assert/strict";
import test from "node:test";

import type { SupabaseClient } from "@supabase/supabase-js";

import { ComposioOwnershipError } from "./client.ts";
import type { ConnectedAccountSummary, ExecuteToolInput, ExecuteToolResult } from "./client.ts";
import {
  CONNECT_COOKIE_NAME,
  CONNECT_ERROR_REDIRECT,
  CONNECT_FAILURE_REDIRECT,
  CONNECT_STATE_TTL_SECONDS,
  CONNECT_SUCCESS_REDIRECT,
  createComposioConnectApi,
  createSupabaseConnectStore,
  decryptConnectState,
  encryptConnectState,
  handleAccountDelete,
  handleAccountDetail,
  handleAccountPatch,
  handleAccountsList,
  handleConnectCallback,
  handleConnectPost,
  maskProviderHint,
} from "./connect.ts";
import type {
  CompletedConnectedAccount,
  ComposioConnectApi,
  ConnectHandlerDeps,
  ConnectState,
  EnabledComposioConfig,
  PersonalComposioAccountRecord,
  PersonalComposioAccountStore,
  PersonalComposioAccountUpsert,
} from "./connect.ts";
import { derivePersonalComposioUserId } from "./identity.ts";
import type { ToolPolicyEntry } from "./policy.ts";
import type { ComposioTransport, ComposioTransportRequest } from "./transport.ts";

const SALT = "unit-test-salt-0123456789-0123456789-0123456789";
const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const RT_A = "33333333-3333-4333-8333-333333333333";
const ROW_A = "44444444-4444-4444-8444-444444444444";
const ROW_B = "55555555-5555-4555-8555-555555555555";
const DERIVED_A = derivePersonalComposioUserId(SALT, USER_A);
const DERIVED_B = derivePersonalComposioUserId(SALT, USER_B);
const NOW_MS = Date.UTC(2026, 7, 24, 12, 0, 0);

const CONFIG: EnabledComposioConfig = {
  enabled: true,
  apiKey: "test-api-key",
  idSalt: SALT,
  callbackOrigin: "https://hub.test",
  baseUrl: "https://backend.composio.dev",
};

class FakeAuthError extends Error {
  readonly status = 401;
}

class FakeApi implements ComposioConnectApi {
  calls: Array<{ method: string; args: unknown[] }> = [];
  completeAuthResult: CompletedConnectedAccount | Error = {
    id: "ca_1",
    userId: DERIVED_A,
    toolkitSlug: "github",
    status: "ACTIVE",
    shared: false,
    providerHint: "admin@example.com",
  };

  async initiateConnectLink(
    userId: string,
    toolkitSlug: string,
    opts: { callbackUrl: string },
  ): Promise<{ redirectUrl: string; connectedAccountId: string }> {
    this.calls.push({ method: "initiateConnectLink", args: [userId, toolkitSlug, opts] });
    return {
      redirectUrl: "https://connect.composio.test/link/abc",
      connectedAccountId: "ca_1",
    };
  }

  /** Overridden per-test for the NO_AUTH toolkits. */
  requiresConnection = true;

  async toolkitRequiresConnection(toolkitSlug: string): Promise<boolean> {
    this.calls.push({ method: "toolkitRequiresConnection", args: [toolkitSlug] });
    return this.requiresConnection;
  }

  async fetchConnectedAccount(connectedAccountId: string): Promise<CompletedConnectedAccount> {
    this.calls.push({ method: "fetchConnectedAccount", args: [connectedAccountId] });
    if (this.completeAuthResult instanceof Error) throw this.completeAuthResult;
    return this.completeAuthResult;
  }

  async setConnectedAccountStatus(connectedAccountId: string, enabled: boolean): Promise<void> {
    this.calls.push({ method: "setConnectedAccountStatus", args: [connectedAccountId, enabled] });
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }
}

/** Ownership map: getConnectedAccount refuses any account not owned by the
 *  expected user, mirroring the real client's guarantee. */
class FakeClient {
  owners = new Map<string, string>();
  statuses = new Map<string, string>();
  calls: string[] = [];
  /** Identity-probe response; null makes the probe find nothing. */
  identityData: unknown = null;
  identityFails = false;

  async executeTool(input: ExecuteToolInput): Promise<ExecuteToolResult> {
    this.calls.push(`execute:${input.toolSlug}`);
    if (this.owners.get(input.connectedAccountId) !== input.userId) {
      throw new ComposioOwnershipError(input.connectedAccountId);
    }
    if (this.identityFails) throw new Error("provider unreachable");
    return { successful: this.identityData !== null, data: this.identityData, error: null };
  }

  async getConnectedAccount(
    accountId: string,
    expectedUserId: string,
  ): Promise<ConnectedAccountSummary> {
    this.calls.push(`get:${accountId}`);
    if (this.owners.get(accountId) !== expectedUserId) {
      throw new ComposioOwnershipError(accountId);
    }
    return {
      id: accountId,
      userId: expectedUserId,
      toolkitSlug: "github",
      status: this.statuses.get(accountId) ?? "ACTIVE",
    };
  }

  async deleteConnectedAccount(accountId: string, expectedUserId: string): Promise<void> {
    this.calls.push(`delete:${accountId}`);
    if (this.owners.get(accountId) !== expectedUserId) {
      throw new ComposioOwnershipError(accountId);
    }
  }
}

class FakeStore implements PersonalComposioAccountStore {
  rows: PersonalComposioAccountRecord[] = [];
  upserts: PersonalComposioAccountUpsert[] = [];
  updates: Array<{ accountId: string; userId: string; patch: Record<string, unknown> }> = [];

  async upsertOwnedAccount(row: PersonalComposioAccountUpsert): Promise<void> {
    this.upserts.push(row);
  }

  async listOwnedAccounts(userId: string): Promise<PersonalComposioAccountRecord[]> {
    return this.rows.filter((row) => row.userId === userId);
  }

  async getOwnedAccount(
    accountId: string,
    userId: string,
  ): Promise<PersonalComposioAccountRecord | null> {
    return this.rows.find((row) => row.id === accountId && row.userId === userId) ?? null;
  }

  async updateOwnedAccount(
    accountId: string,
    userId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    this.updates.push({ accountId, userId, patch });
  }
}

function accountRow(overrides: Partial<PersonalComposioAccountRecord> = {}): PersonalComposioAccountRecord {
  return {
    id: ROW_A,
    userId: USER_A,
    runtimeId: RT_A,
    toolkitSlug: "github",
    connectedAccountId: "ca_1",
    accountLabel: null,
    providerAccountHint: "a•••@example.com",
    status: "active",
    lastCheckedAt: null,
    createdAt: "2026-08-24T00:00:00.000Z",
    revokedAt: null,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ConnectHandlerDeps> = {}) {
  const api = new FakeApi();
  const client = new FakeClient();
  const store = new FakeStore();
  const deps: ConnectHandlerDeps = {
    requireIdentity: async () => ({ userId: USER_A }),
    getConfig: () => CONFIG,
    resolveRuntimeId: async () => RT_A,
    createApi: () => api,
    createClient: () => client,
    createStore: () => store,
    now: () => NOW_MS,
    nonce: () => "test-nonce",
    ...overrides,
  };
  return { deps, api, client, store };
}

async function mintCookie(toolkit = "github", label?: string): Promise<string> {
  const { deps } = makeDeps();
  const result = await handleConnectPost(deps, { toolkit, ...(label !== undefined ? { label } : {}) });
  assert.equal(result.status, 200);
  assert.ok(result.setCookie);
  return result.setCookie.value;
}

// ---- POST /connect -------------------------------------------------------

test("connect POST returns a redirect URL and a bound state cookie", async () => {
  const { deps, api } = makeDeps();
  const result = await handleConnectPost(deps, { toolkit: "github", label: "Work GitHub" });
  assert.equal(result.status, 200);
  assert.equal(result.body.redirectUrl, "https://connect.composio.test/link/abc");

  // The link is only requested after the toolkit is confirmed to need one.
  assert.deepEqual(api.methods(), ["toolkitRequiresConnection", "initiateConnectLink"]);
  // The Composio call is scoped to the DERIVED id, never the raw auth uuid.
  const [derivedId, toolkit, opts] = api.calls[1].args as [string, string, { callbackUrl: string }];
  assert.ok(derivedId.startsWith("cmp_p_"));
  assert.equal(derivedId, DERIVED_A);
  assert.ok(!derivedId.includes(USER_A));
  assert.equal(toolkit, "github");
  assert.equal(opts.callbackUrl, "https://hub.test/api/personal/composio/callback");

  const cookie = result.setCookie;
  assert.ok(cookie);
  assert.equal(cookie.name, CONNECT_COOKIE_NAME);
  assert.equal(cookie.maxAgeSeconds, CONNECT_STATE_TTL_SECONDS);
  const state = decryptConnectState(SALT, cookie.value, NOW_MS);
  assert.equal(state.userId, USER_A);
  assert.equal(state.runtimeId, RT_A);
  assert.equal(state.toolkit, "github");
  assert.equal(state.connectedAccountId, "ca_1");
  assert.equal(state.label, "Work GitHub");
  assert.equal(state.exp - state.iat, CONNECT_STATE_TTL_SECONDS);
});

test("connect POST refuses unauthenticated callers before any Composio call", async () => {
  const { deps, api } = makeDeps({
    requireIdentity: async () => {
      throw new FakeAuthError("Sign in first.");
    },
  });
  const result = await handleConnectPost(deps, { toolkit: "github" });
  assert.equal(result.status, 401);
  assert.equal(api.calls.length, 0);
  assert.equal(result.setCookie, undefined);
});

test("connect POST is 404 when the feature flag is off", async () => {
  const { deps, api } = makeDeps({ getConfig: () => ({ enabled: false }) });
  const result = await handleConnectPost(deps, { toolkit: "github" });
  assert.equal(result.status, 404);
  assert.equal(api.calls.length, 0);
});

test("connect POST accepts a toolkit the catalog says nothing about", async () => {
  // The catalog is no longer an allowlist for *connecting*: the owner can link
  // any toolkit Composio offers. Per-tool risk is decided at execution time.
  const { deps, api } = makeDeps();
  const result = await handleConnectPost(deps, { toolkit: "dropbox" });
  assert.equal(result.status, 200);
  assert.deepEqual(api.methods(), ["toolkitRequiresConnection", "initiateConnectLink"]);
});

test("connect POST refuses a NO_AUTH toolkit instead of starting a dead link", async () => {
  // Instacart, Hacker News, Yelp and ~30 others authenticate as NO_AUTH: there
  // is no provider app to authorize, so /connected_accounts/link has nothing to
  // hand back and the owner used to see a bare failure on an app that already
  // works. Refuse in a sentence that says so, and never call the link endpoint.
  const { deps, api } = makeDeps();
  api.requiresConnection = false;
  const result = await handleConnectPost(deps, { toolkit: "instacart" });
  assert.equal(result.status, 422);
  assert.match(String(result.body.error), /needs no connection/i);
  assert.deepEqual(api.methods(), ["toolkitRequiresConnection"]);
  assert.equal(result.setCookie, undefined);
});

test("connect POST still refuses a malformed toolkit slug with 422", async () => {
  const { deps, api } = makeDeps();
  for (const toolkit of ["", "Not A Slug", "../etc/passwd", "UPPERCASE"]) {
    const result = await handleConnectPost(deps, { toolkit });
    assert.equal(result.status, 422, `${toolkit} must be refused`);
  }
  assert.equal(api.calls.length, 0);
});

test("connect POST refuses blocked toolkits with 422 (deny by default)", async () => {
  const blockedCatalog: ToolPolicyEntry[] = [
    {
      toolkit: "notion",
      tool: "NOTION_SEARCH",
      version: "v1",
      decision: "blocked",
      maxOutputBytes: 1024,
    },
  ];
  const { deps, api } = makeDeps({ catalog: blockedCatalog });
  const result = await handleConnectPost(deps, { toolkit: "notion" });
  assert.equal(result.status, 422);
  assert.equal(api.calls.length, 0);
});

test("connect POST rejects labels over 64 characters", async () => {
  const { deps, api } = makeDeps();
  const result = await handleConnectPost(deps, { toolkit: "github", label: "x".repeat(65) });
  assert.equal(result.status, 422);
  assert.equal(api.calls.length, 0);
});

test("connect POST rejects malformed bodies and missing runtimes", async () => {
  const { deps } = makeDeps();
  assert.equal((await handleConnectPost(deps, null)).status, 400);
  assert.equal((await handleConnectPost(deps, "github")).status, 400);

  const { deps: noRuntime, api } = makeDeps({ resolveRuntimeId: async () => null });
  const result = await handleConnectPost(noRuntime, { toolkit: "github" });
  assert.equal(result.status, 409);
  assert.equal(api.calls.length, 0);
});

// ---- State cookie crypto -------------------------------------------------

test("connect state roundtrips, and tampering or the wrong salt is refused", () => {
  const state: ConnectState = {
    v: 1,
    userId: USER_A,
    runtimeId: RT_A,
    toolkit: "github",
    connectedAccountId: "ca_1",
    nonce: "n1",
    iat: Math.floor(NOW_MS / 1000),
    exp: Math.floor(NOW_MS / 1000) + 60,
  };
  const cookie = encryptConnectState(SALT, state);
  assert.deepEqual(decryptConnectState(SALT, cookie, NOW_MS), state);

  // Flip one ciphertext character → authentication fails.
  const parts = cookie.split(".");
  const flipped = parts[2][0] === "A" ? "B" : "A";
  parts[2] = flipped + parts[2].slice(1);
  assert.throws(() => decryptConnectState(SALT, parts.join("."), NOW_MS));

  // A different salt can never read it.
  assert.throws(() => decryptConnectState("another-salt-0123456789-0123456789-01234", cookie, NOW_MS));
  // Garbage shapes are refused uniformly.
  assert.throws(() => decryptConnectState(SALT, "v1.zz.zz", NOW_MS));
  assert.throws(() => decryptConnectState(SALT, "", NOW_MS));
});

test("connect state expires after its exp and never outlives the TTL ceiling", () => {
  const iat = Math.floor(NOW_MS / 1000);
  const state: ConnectState = {
    v: 1,
    userId: USER_A,
    runtimeId: RT_A,
    toolkit: "github",
    connectedAccountId: "ca_1",
    nonce: "n1",
    iat,
    exp: iat + CONNECT_STATE_TTL_SECONDS,
  };
  const cookie = encryptConnectState(SALT, state);
  assert.ok(decryptConnectState(SALT, cookie, NOW_MS));
  assert.throws(() =>
    decryptConnectState(SALT, cookie, NOW_MS + (CONNECT_STATE_TTL_SECONDS + 1) * 1000),
  );

  // A forged far-future exp (beyond the TTL ceiling) is refused even when
  // "not yet expired".
  const forged = encryptConnectState(SALT, { ...state, exp: iat + 86400 });
  assert.throws(() => decryptConnectState(SALT, forged, NOW_MS));
});

// ---- GET /callback -------------------------------------------------------

test("callback completes auth, verifies ownership, and persists a masked hint", async () => {
  const cookie = await mintCookie("github", "Work GitHub");
  const { deps, api, client, store } = makeDeps();
  client.owners.set("ca_1", DERIVED_A);

  const result = await handleConnectCallback(deps, cookie);
  assert.equal(result.path, CONNECT_SUCCESS_REDIRECT);
  assert.equal(result.clearCookie, true);

  assert.deepEqual(api.methods(), ["fetchConnectedAccount"]);
  assert.deepEqual(client.calls, ["get:ca_1"]);
  assert.equal(store.upserts.length, 1);
  const upsert = store.upserts[0];
  assert.equal(upsert.userId, USER_A);
  assert.equal(upsert.runtimeId, RT_A);
  assert.equal(upsert.toolkitSlug, "github");
  assert.equal(upsert.connectedAccountId, "ca_1");
  assert.equal(upsert.accountLabel, "Work GitHub");
  assert.equal(upsert.status, "active");
  // The full provider email never reaches the store.
  assert.equal(upsert.providerAccountHint, "a•••@example.com");
  assert.ok(!String(upsert.providerAccountHint).includes("marlon@"));
});

test("callback asks the provider who it connected when Composio does not say", async () => {
  // The live payload usually carries no provider identity (see
  // parseConnectedAccount), which is why a connected mailbox used to show as
  // "Gmail account" with no way to tell which one.
  const cookie = await mintCookie("gmail");
  const { deps, api, client, store } = makeDeps();
  client.owners.set("ca_1", DERIVED_A);
  api.completeAuthResult = {
    id: "ca_1",
    userId: DERIVED_A,
    toolkitSlug: "gmail",
    status: "ACTIVE",
    shared: false,
    providerHint: null,
  };
  client.identityData = { emailAddress: "user@example.com" };

  const result = await handleConnectCallback(deps, cookie);
  assert.equal(result.path, CONNECT_SUCCESS_REDIRECT);
  assert.ok(client.calls.includes("execute:GMAIL_GET_PROFILE"));
  // Masked on the way in, exactly like a hint Composio supplies itself.
  assert.equal(store.upserts[0].providerAccountHint, "u•••@example.com");
});

test("a failed identity probe still connects, just without a name", async () => {
  const cookie = await mintCookie("gmail");
  const { deps, api, client, store } = makeDeps();
  client.owners.set("ca_1", DERIVED_A);
  api.completeAuthResult = {
    id: "ca_1",
    userId: DERIVED_A,
    toolkitSlug: "gmail",
    status: "ACTIVE",
    shared: false,
    providerHint: null,
  };
  client.identityFails = true;

  const result = await handleConnectCallback(deps, cookie);
  assert.equal(result.path, CONNECT_SUCCESS_REDIRECT);
  assert.equal(store.upserts.length, 1);
  assert.equal(store.upserts[0].providerAccountHint, null);
});

test("callback refuses a cross-user cookie with nothing persisted (session fixation)", async () => {
  // Cookie minted for user A; the browser session completing it belongs to B.
  const cookie = await mintCookie();
  const { deps, api, store } = makeDeps({
    requireIdentity: async () => ({ userId: USER_B }),
  });

  const result = await handleConnectCallback(deps, cookie);
  assert.equal(result.path, CONNECT_ERROR_REDIRECT);
  assert.equal(result.clearCookie, true);
  // No Composio call was made and nothing was persisted.
  assert.equal(api.calls.length, 0);
  assert.equal(store.upserts.length, 0);
  assert.equal(store.updates.length, 0);
});

test("callback refuses missing, tampered, and expired cookies", async () => {
  const { deps, api, store } = makeDeps();

  assert.equal((await handleConnectCallback(deps, null)).path, CONNECT_ERROR_REDIRECT);
  assert.equal((await handleConnectCallback(deps, "not-a-cookie")).path, CONNECT_ERROR_REDIRECT);

  const cookie = await mintCookie();
  const parts = cookie.split(".");
  parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
  assert.equal((await handleConnectCallback(deps, parts.join("."))).path, CONNECT_ERROR_REDIRECT);

  const { deps: lateDeps } = makeDeps({
    now: () => NOW_MS + (CONNECT_STATE_TTL_SECONDS + 5) * 1000,
  });
  assert.equal((await handleConnectCallback(lateDeps, cookie)).path, CONNECT_ERROR_REDIRECT);

  assert.equal(api.calls.length, 0);
  assert.equal(store.upserts.length, 0);
});

test("callback refuses when Composio returns a foreign-owned account", async () => {
  const cookie = await mintCookie();
  const { deps, api, client, store } = makeDeps();
  api.completeAuthResult = {
    id: "ca_foreign",
    userId: DERIVED_B, // owned by someone else
    toolkitSlug: "github",
    status: "ACTIVE",
    shared: false,
    providerHint: null,
  };
  const result = await handleConnectCallback(deps, cookie);
  assert.equal(result.path, CONNECT_FAILURE_REDIRECT);
  assert.equal(store.upserts.length, 0);
  // Refused locally before the client-layer fetch.
  assert.equal(client.calls.length, 0);
});

test("callback refuses shared accounts and toolkit mismatches", async () => {
  const shared = await mintCookie();
  const { deps, api, store } = makeDeps();
  api.completeAuthResult = {
    id: "ca_1",
    userId: DERIVED_A,
    toolkitSlug: "github",
    status: "ACTIVE",
    shared: true,
    providerHint: null,
  };
  assert.equal((await handleConnectCallback(deps, shared)).path, CONNECT_FAILURE_REDIRECT);
  assert.equal(store.upserts.length, 0);

  const { deps: mismatchDeps, api: mismatchApi, store: mismatchStore } = makeDeps();
  mismatchApi.completeAuthResult = {
    id: "ca_1",
    userId: DERIVED_A,
    toolkitSlug: "slack", // cookie says github
    status: "ACTIVE",
    shared: false,
    providerHint: null,
  };
  assert.equal(
    (await handleConnectCallback(mismatchDeps, await mintCookie())).path,
    CONNECT_FAILURE_REDIRECT,
  );
  assert.equal(mismatchStore.upserts.length, 0);
});

// ---- Accounts list -------------------------------------------------------

test("accounts list returns only the caller's rows and hides Composio ids", async () => {
  const { deps, store } = makeDeps();
  store.rows = [
    accountRow(),
    accountRow({ id: ROW_B, userId: USER_B, connectedAccountId: "ca_b" }),
  ];
  const result = await handleAccountsList(deps);
  assert.equal(result.status, 200);
  const accounts = result.body.accounts as Array<Record<string, unknown>>;
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].id, ROW_A);
  // The Composio connected_account_id never reaches the browser.
  assert.ok(!("connectedAccountId" in accounts[0]));
  assert.ok(!JSON.stringify(result.body).includes("ca_1"));
});

test("accounts list names an account connected before the probe existed", async () => {
  // Marlon's two Gmail rows and one GitHub row were all stored with a null
  // hint, so the page could only say "Gmail account" — which is why he
  // connected the same mailbox twice. Existing rows have to self-heal; nobody
  // is going to reconnect a third time.
  const { deps, client, store } = makeDeps();
  client.owners.set("ca_gmail", DERIVED_A);
  client.identityData = { emailAddress: "user@example.com" };
  store.rows = [
    accountRow({ toolkitSlug: "gmail", connectedAccountId: "ca_gmail", providerAccountHint: null }),
  ];

  const result = await handleAccountsList(deps);
  assert.equal(result.status, 200);
  const accounts = result.body.accounts as Array<Record<string, unknown>>;
  assert.equal(accounts[0].providerHint, "u•••@example.com");
  // Persisted too, so the next page load costs no probe.
  assert.deepEqual(store.updates[0].patch, { provider_account_hint: "u•••@example.com" });
  assert.equal(store.updates[0].userId, USER_A);
});

test("accounts already named are never re-probed", async () => {
  const { deps, client, store } = makeDeps();
  store.rows = [accountRow()]; // hint already present
  await handleAccountsList(deps);
  assert.equal(client.calls.filter((call) => call.startsWith("execute:")).length, 0);
  assert.equal(store.updates.length, 0);
});

test("a revoked account is not probed", async () => {
  const { deps, client, store } = makeDeps();
  store.rows = [
    accountRow({ toolkitSlug: "gmail", providerAccountHint: null, status: "revoked" }),
  ];
  await handleAccountsList(deps);
  assert.equal(client.calls.filter((call) => call.startsWith("execute:")).length, 0);
});

test("a failed backfill probe still returns the listing", async () => {
  const { deps, client, store } = makeDeps();
  client.identityFails = true;
  store.rows = [accountRow({ toolkitSlug: "gmail", providerAccountHint: null })];
  const result = await handleAccountsList(deps);
  assert.equal(result.status, 200);
  const accounts = result.body.accounts as Array<Record<string, unknown>>;
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].providerHint, null);
});

test("backfill never probes another user's rows", async () => {
  const { deps, client, store } = makeDeps();
  store.rows = [
    accountRow({ id: ROW_B, userId: USER_B, toolkitSlug: "gmail", connectedAccountId: "ca_b", providerAccountHint: null }),
  ];
  const result = await handleAccountsList(deps);
  assert.equal((result.body.accounts as unknown[]).length, 0);
  assert.equal(client.calls.filter((call) => call.startsWith("execute:")).length, 0);
});

test("accounts list requires auth and the feature flag", async () => {
  const { deps } = makeDeps({
    requireIdentity: async () => {
      throw new FakeAuthError("Sign in first.");
    },
  });
  assert.equal((await handleAccountsList(deps)).status, 401);

  const { deps: offDeps } = makeDeps({ getConfig: () => ({ enabled: false }) });
  assert.equal((await handleAccountsList(offDeps)).status, 404);
});

// ---- Account detail / mutate / delete -----------------------------------

test("detail refreshes live status and stamps last_checked_at", async () => {
  const { deps, client, store } = makeDeps();
  store.rows = [accountRow()];
  client.owners.set("ca_1", DERIVED_A);
  client.statuses.set("ca_1", "DISABLED");

  const result = await handleAccountDetail(deps, ROW_A);
  assert.equal(result.status, 200);
  const account = result.body.account as Record<string, unknown>;
  assert.equal(account.status, "disabled");
  assert.equal(store.updates.length, 1);
  assert.equal(store.updates[0].userId, USER_A);
  assert.equal(store.updates[0].patch.status, "disabled");
  assert.equal(typeof store.updates[0].patch.last_checked_at, "string");
});

test("detail on a non-owned or unknown id is 404 with zero Composio calls", async () => {
  const { deps, client, api, store } = makeDeps();
  // The row exists but belongs to user B.
  store.rows = [accountRow({ id: ROW_B, userId: USER_B, connectedAccountId: "ca_b" })];

  assert.equal((await handleAccountDetail(deps, ROW_B)).status, 404);
  assert.equal((await handleAccountDetail(deps, ROW_A)).status, 404);
  assert.equal((await handleAccountDetail(deps, "not-a-uuid")).status, 404);
  assert.equal(client.calls.length, 0);
  assert.equal(api.calls.length, 0);
  assert.equal(store.updates.length, 0);
});

test("patch disables and enables through the ownership-verified account", async () => {
  const { deps, client, api, store } = makeDeps();
  store.rows = [accountRow()];
  client.owners.set("ca_1", DERIVED_A);

  const disabled = await handleAccountPatch(deps, ROW_A, { action: "disable" });
  assert.equal(disabled.status, 200);
  assert.deepEqual(client.calls, ["get:ca_1"]);
  assert.deepEqual(api.calls, [
    { method: "setConnectedAccountStatus", args: ["ca_1", false] },
  ]);
  assert.equal(store.updates[0].patch.status, "disabled");

  const enabled = await handleAccountPatch(deps, ROW_A, { action: "enable" });
  assert.equal(enabled.status, 200);
  assert.equal(store.updates[1].patch.status, "active");

  assert.equal((await handleAccountPatch(deps, ROW_A, { action: "nuke" })).status, 400);
});

test("patch and delete on a non-owned id are 404 with zero Composio calls", async () => {
  const { deps, client, api, store } = makeDeps();
  store.rows = [accountRow({ id: ROW_B, userId: USER_B, connectedAccountId: "ca_b" })];

  assert.equal((await handleAccountPatch(deps, ROW_B, { action: "disable" })).status, 404);
  assert.equal((await handleAccountDelete(deps, ROW_B)).status, 404);
  assert.equal(client.calls.length, 0);
  assert.equal(api.calls.length, 0);
  assert.equal(store.updates.length, 0);
});

test("delete removes the remote account (v3's revocation surface) and marks the row revoked", async () => {
  const { deps, client, api, store } = makeDeps();
  store.rows = [accountRow()];
  client.owners.set("ca_1", DERIVED_A);

  const result = await handleAccountDelete(deps, ROW_A);
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "revoked");
  // Ownership verify → ownership-verified delete, in that order. Verified
  // 2026-08-26: v3 has no separate revoke endpoint — DELETE is the
  // disconnect, so no connect-api call happens at all.
  assert.deepEqual(client.calls, ["get:ca_1", "delete:ca_1"]);
  assert.deepEqual(api.methods(), []);
  assert.equal(store.updates.length, 1);
  assert.equal(store.updates[0].patch.status, "revoked");
  assert.equal(typeof store.updates[0].patch.revoked_at, "string");
});

test("a remote ownership refusal surfaces as 404, never as the foreign account", async () => {
  const { deps, client, store } = makeDeps();
  store.rows = [accountRow()];
  // Composio says the account belongs to someone else (drifted state).
  client.owners.set("ca_1", DERIVED_B);
  const result = await handleAccountDetail(deps, ROW_A);
  assert.equal(result.status, 404);
  assert.equal(store.updates.length, 0);
});

// ---- Provider hint masking ----------------------------------------------

test("maskProviderHint masks emails to first char + domain", () => {
  assert.equal(maskProviderHint("admin@example.com"), "a•••@example.com");
  assert.equal(maskProviderHint("a@b.co"), "a•••@b.co");
  assert.equal(maskProviderHint("octocat"), "octocat");
  assert.equal(maskProviderHint("  "), null);
  assert.equal(maskProviderHint(null), null);
  assert.equal(maskProviderHint(undefined), null);
  const masked = maskProviderHint("very.long.local.part@example.com");
  assert.ok(masked !== null && !masked.includes("very.long.local.part"));
});

// ---- Supabase store scoping (fake supabase) ------------------------------

interface FakeQueryResult {
  data: unknown;
  error: { message: string } | null;
}

class FakeQuery implements PromiseLike<FakeQueryResult> {
  filters: Array<[string, unknown]> = [];
  orders: string[] = [];
  op: string | null = null;
  payload: unknown = null;

  private readonly result: FakeQueryResult;

  constructor(result: FakeQueryResult) {
    this.result = result;
  }

  select(): FakeQuery {
    this.op ??= "select";
    return this;
  }
  upsert(row: unknown, opts?: unknown): FakeQuery {
    this.op = "upsert";
    this.payload = { row, opts };
    return this;
  }
  update(patch: unknown): FakeQuery {
    this.op = "update";
    this.payload = patch;
    return this;
  }
  eq(column: string, value: unknown): FakeQuery {
    this.filters.push([column, value]);
    return this;
  }
  order(column: string): FakeQuery {
    this.orders.push(column);
    return this;
  }
  maybeSingle(): Promise<FakeQueryResult> {
    return Promise.resolve(this.result);
  }
  then<T1 = FakeQueryResult, T2 = never>(
    onfulfilled?: ((value: FakeQueryResult) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
  ): Promise<T1 | T2> {
    return Promise.resolve(this.result).then(onfulfilled, onrejected);
  }
}

function makeFakeSupabase(result: FakeQueryResult) {
  const queries: Array<{ table: string; query: FakeQuery }> = [];
  const supabase = {
    from(table: string): FakeQuery {
      const query = new FakeQuery(result);
      queries.push({ table, query });
      return query;
    },
  } as unknown as SupabaseClient;
  return { supabase, queries };
}

function dbRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ROW_A,
    user_id: USER_A,
    runtime_id: RT_A,
    toolkit_slug: "github",
    connected_account_id: "ca_1",
    account_label: null,
    provider_account_hint: "a•••@example.com",
    status: "active",
    last_checked_at: null,
    created_at: "2026-08-24T00:00:00.000Z",
    revoked_at: null,
    ...overrides,
  };
}

test("supabase store scopes every query to the owning user", async () => {
  const { supabase, queries } = makeFakeSupabase({ data: [dbRow()], error: null });
  const store = createSupabaseConnectStore(supabase);

  const rows = await store.listOwnedAccounts(USER_A);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].userId, USER_A);
  assert.deepEqual(queries[0].query.filters, [["user_id", USER_A]]);
  assert.deepEqual(queries[0].query.orders, ["toolkit_slug", "created_at"]);

  await store.getOwnedAccount(ROW_A, USER_A);
  assert.deepEqual(queries[1].query.filters, [
    ["id", ROW_A],
    ["user_id", USER_A],
  ]);

  await store.updateOwnedAccount(ROW_A, USER_A, { status: "disabled" });
  assert.equal(queries[2].query.op, "update");
  assert.deepEqual(queries[2].query.filters, [
    ["id", ROW_A],
    ["user_id", USER_A],
  ]);

  await store.upsertOwnedAccount({
    userId: USER_A,
    runtimeId: RT_A,
    toolkitSlug: "github",
    connectedAccountId: "ca_1",
    accountLabel: null,
    providerAccountHint: "a•••@example.com",
    status: "active",
  });
  const upsert = queries[3].query.payload as { row: Record<string, unknown>; opts: { onConflict: string } };
  assert.equal(queries[3].query.op, "upsert");
  assert.equal(upsert.row.user_id, USER_A);
  assert.equal(upsert.opts.onConflict, "user_id,connected_account_id");
});

test("supabase store surfaces query errors as 503, not data", async () => {
  const { supabase } = makeFakeSupabase({ data: null, error: { message: "boom" } });
  const store = createSupabaseConnectStore(supabase);
  await assert.rejects(store.listOwnedAccounts(USER_A), (error: unknown) => {
    assert.equal((error as { status?: number }).status, 503);
    return true;
  });
});

// ---- Connect-link API over a fake transport ------------------------------

class RecordingTransport implements ComposioTransport {
  requests: ComposioTransportRequest[] = [];
  responses: Array<{ status: number; json: unknown }> = [];

  async request(req: ComposioTransportRequest): Promise<{ status: number; json: unknown }> {
    this.requests.push(req);
    const next = this.responses.shift();
    if (!next) throw new Error(`unexpected request ${req.method} ${req.path}`);
    return next;
  }
}

test("connect api links via auth config and finalizes by re-fetching the account", async () => {
  const transport = new RecordingTransport();
  // The link flow resolves an auth config first: the live API rejects
  // toolkit_slug with "Error in payload.auth_config_id: Required".
  transport.responses.push({ status: 200, json: { items: [{ id: "ac_github" }] } });
  transport.responses.push({
    status: 200,
    json: {
      redirect_url: "https://connect.test/x",
      connected_account_id: "ca_1",
      link_token: "lk_1",
      expires_at: "2026-08-26T00:10:00Z",
    },
  });
  const api = createComposioConnectApi(transport);
  const link = await api.initiateConnectLink(DERIVED_A, "github", {
    callbackUrl: "https://hub.test/api/personal/composio/callback",
  });
  assert.equal(link.connectedAccountId, "ca_1");
  assert.equal(transport.requests[0].path, "/auth_configs");
  assert.equal(transport.requests[1].method, "POST");
  assert.equal(transport.requests[1].path, "/connected_accounts/link");
  const body = transport.requests[1].body as Record<string, unknown>;
  assert.equal(body.user_id, DERIVED_A);
  assert.equal(body.auth_config_id, "ac_github");
  assert.equal(body.toolkit_slug, undefined);

  // Live GET /connected_accounts/{id} shape (verified 2026-08-26), including
  // the experimental ACL block for a PRIVATE account.
  transport.responses.push({
    status: 200,
    json: {
      id: "ca_1",
      user_id: DERIVED_A,
      toolkit: { slug: "github" },
      status: "ACTIVE",
      experimental: { account_type: "PRIVATE" },
    },
  });
  const completed = await api.fetchConnectedAccount("ca_1");
  assert.equal(completed.id, "ca_1");
  assert.equal(completed.userId, DERIVED_A);
  assert.equal(completed.toolkitSlug, "github");
  assert.equal(completed.shared, false);
  assert.equal(transport.requests[2].path, "/connected_accounts/ca_1");

  // A SHARED account_type parses as shared (refused upstream by the callback).
  transport.responses.push({
    status: 200,
    json: {
      id: "ca_2",
      user_id: DERIVED_A,
      toolkit: { slug: "github" },
      status: "ACTIVE",
      experimental: { account_type: "SHARED" },
    },
  });
  const sharedAccount = await api.fetchConnectedAccount("ca_2");
  assert.equal(sharedAccount.shared, true);

  // Status PATCH sends exactly { enabled } to the status endpoint.
  transport.responses.push({ status: 200, json: { success: true } });
  await api.setConnectedAccountStatus("ca_1", false);
  const patch = transport.requests[4];
  assert.equal(patch.method, "PATCH");
  assert.equal(patch.path, "/connected_accounts/ca_1/status");
  assert.deepEqual(patch.body, { enabled: false });
});
