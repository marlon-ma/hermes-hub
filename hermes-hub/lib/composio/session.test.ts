import assert from "node:assert/strict";
import test from "node:test";

import {
  ComposioApiError,
  ComposioOwnershipError,
  ComposioSharedAccountError,
  PersonalComposioClient,
} from "./client.ts";
import {
  catalogToolkitSlugs,
  createPersonalSession,
  decryptSessionId,
  encryptSessionId,
} from "./session.ts";
import type { ToolPolicyEntry } from "./policy.ts";
import { ComposioTimeoutError } from "./transport.ts";
import type {
  ComposioTransport,
  ComposioTransportRequest,
  ComposioTransportResponse,
} from "./transport.ts";

const USER_A = "cmp_p_userAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const USER_B = "cmp_p_userBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const SALT = "unit-test-salt-0123456789-0123456789-0123456789";

/** Records every request; replays a queue of canned responses/errors. */
class FakeTransport implements ComposioTransport {
  requests: ComposioTransportRequest[] = [];
  private queue: Array<ComposioTransportResponse | Error> = [];

  respond(...items: Array<ComposioTransportResponse | Error>): void {
    this.queue.push(...items);
  }

  async request(req: ComposioTransportRequest): Promise<ComposioTransportResponse> {
    this.requests.push(req);
    const next = this.queue.shift();
    if (next === undefined) {
      throw new Error(`FakeTransport: unexpected request ${req.method} ${req.path}`);
    }
    if (next instanceof Error) throw next;
    return next;
  }
}

function makeClient(): { transport: FakeTransport; client: PersonalComposioClient } {
  const transport = new FakeTransport();
  // retryBaseDelayMs 0 keeps backoff instantaneous in tests.
  const client = new PersonalComposioClient(transport, { retryBaseDelayMs: 0 });
  return { transport, client };
}

function accountPayload(userId: string, id = "ca_1", extra: Record<string, unknown> = {}) {
  return {
    status: 200,
    json: { id, user_id: userId, toolkit: { slug: "github" }, status: "ACTIVE", ...extra },
  };
}

// ---- user scoping -------------------------------------------------------

test("every call carries the derived user id on the wire", async () => {
  const { transport, client } = makeClient();

  // initiateConnection resolves the toolkit's auth config first; an existing one
  // is reused, so this adds a single GET before the link POST.
  transport.respond({ status: 200, json: { items: [{ id: "ac_github" }] } });
  transport.respond({
    status: 200,
    // Live link-response shape: connected_account_id + redirect_url (+
    // link_token / expires_at, ignored).
    json: { connected_account_id: "ca_req_1", redirect_url: "https://connect.composio.example/x" },
  });
  await client.initiateConnection(USER_A, "github", {
    callbackUrl: "https://hub.example.com/api/personal/composio/callback",
  });

  transport.respond({ status: 200, json: { items: [] } });
  await client.listConnectedAccounts(USER_A);

  transport.respond({ status: 200, json: { session_id: "sess_1" } });
  await client.createSession(USER_A, { toolkits: ["github"] });

  transport.respond(accountPayload(USER_A, "ca_1"));
  transport.respond({ status: 200, json: { successful: true, data: {} } });
  await client.executeTool({
    userId: USER_A,
    toolSlug: "GITHUB_GET_A_REPOSITORY",
    connectedAccountId: "ca_1",
    arguments: { owner: "acme", repo: "hermes" },
  });

  const [, link, list, session, , execute] = transport.requests;
  assert.equal((link.body as Record<string, unknown>).user_id, USER_A);
  assert.equal(list.query?.user_ids, USER_A);
  assert.equal((session.body as Record<string, unknown>).user_id, USER_A);
  assert.equal((execute.body as Record<string, unknown>).user_id, USER_A);
  // Scoping is stable: no request anywhere mentions another user.
  for (const req of transport.requests) {
    assert.ok(!JSON.stringify(req).includes(USER_B));
  }
});

test("initiateConnection links by auth_config_id, creating the config on first use", async () => {
  const { transport, client } = makeClient();

  // Fresh project: no auth config for the toolkit yet.
  transport.respond({ status: 200, json: { items: [] } });
  transport.respond({
    status: 200,
    json: { toolkit: { slug: "github" }, auth_config: { id: "ac_new", auth_scheme: "OAUTH2" } },
  });
  transport.respond({
    status: 200,
    json: { connected_account_id: "ca_1", redirect_url: "https://connect.composio.example/x" },
  });
  await client.initiateConnection(USER_A, "github", {
    callbackUrl: "https://hub.example.com/api/personal/composio/callback",
  });

  const [lookup, create, link] = transport.requests;
  assert.equal(lookup.path, "/auth_configs");
  assert.equal(lookup.query?.toolkit_slug, "github");
  assert.equal(create.method, "POST");
  assert.deepEqual(create.body, { toolkit: { slug: "github" } });
  // The live API rejects toolkit_slug here with
  // "Error in payload.auth_config_id: Required".
  const linkBody = link.body as Record<string, unknown>;
  assert.equal(linkBody.auth_config_id, "ac_new");
  assert.equal(linkBody.toolkit_slug, undefined);

  // Second call for the same toolkit reuses the cached id — no extra lookup.
  transport.respond({
    status: 200,
    json: { connected_account_id: "ca_2", redirect_url: "https://connect.composio.example/y" },
  });
  await client.initiateConnection(USER_A, "github", {
    callbackUrl: "https://hub.example.com/api/personal/composio/callback",
  });
  assert.equal(transport.requests.length, 4);
  assert.equal(
    (transport.requests[3].body as Record<string, unknown>).auth_config_id,
    "ac_new",
  );
});

test("listConnectedAccounts throws instead of leaking a foreign row", async () => {
  const { transport, client } = makeClient();
  transport.respond({
    status: 200,
    json: { items: [accountPayload(USER_A, "ca_a").json, accountPayload(USER_B, "ca_b").json] },
  });
  await assert.rejects(
    client.listConnectedAccounts(USER_A),
    ComposioOwnershipError,
  );
});

// ---- ownership guard ----------------------------------------------------

test("getConnectedAccount rejects an account owned by another user", async () => {
  const { transport, client } = makeClient();
  transport.respond(accountPayload(USER_B, "ca_foreign"));
  await assert.rejects(
    client.getConnectedAccount("ca_foreign", USER_A),
    (error: unknown) => {
      assert.ok(error instanceof ComposioOwnershipError);
      // The foreign user's id never appears in the error surface.
      assert.ok(!error.message.includes(USER_B));
      return true;
    },
  );
});

test("deleteConnectedAccount never issues DELETE for a foreign account", async () => {
  const { transport, client } = makeClient();
  transport.respond(accountPayload(USER_B, "ca_foreign"));
  await assert.rejects(
    client.deleteConnectedAccount("ca_foreign", USER_A),
    ComposioOwnershipError,
  );
  assert.deepEqual(
    transport.requests.map((req) => req.method),
    ["GET"], // ownership check only — the DELETE was never sent
  );
});

test("executeTool refuses to run against a foreign account", async () => {
  const { transport, client } = makeClient();
  transport.respond(accountPayload(USER_B, "ca_foreign"));
  await assert.rejects(
    client.executeTool({
      userId: USER_A,
      toolSlug: "GITHUB_GET_A_REPOSITORY",
      connectedAccountId: "ca_foreign",
      arguments: {},
    }),
    ComposioOwnershipError,
  );
  // No execute POST ever left the client.
  assert.ok(transport.requests.every((req) => !req.path.startsWith("/tools/execute")));
});

test("shared accounts are refused even for their owner (PRIVATE only)", async () => {
  // Live ACL shape (verified 2026-08-26): experimental.account_type.
  const { transport, client } = makeClient();
  transport.respond(
    accountPayload(USER_A, "ca_shared", { experimental: { account_type: "SHARED" } }),
  );
  await assert.rejects(
    client.getConnectedAccount("ca_shared", USER_A),
    ComposioSharedAccountError,
  );
  // Legacy spelling still refuses (belt-and-braces).
  transport.respond(accountPayload(USER_A, "ca_shared2", { is_shared: true }));
  await assert.rejects(
    client.getConnectedAccount("ca_shared2", USER_A),
    ComposioSharedAccountError,
  );
  // An explicit PRIVATE account_type is accepted.
  transport.respond(
    accountPayload(USER_A, "ca_private", { experimental: { account_type: "PRIVATE" } }),
  );
  const account = await client.getConnectedAccount("ca_private", USER_A);
  assert.equal(account.id, "ca_private");
});

test("createTrigger verifies account ownership before the upsert POST", async () => {
  const { transport, client } = makeClient();
  transport.respond(accountPayload(USER_B, "ca_foreign"));
  await assert.rejects(
    client.createTrigger({
      userId: USER_A,
      triggerSlug: "GITHUB_COMMIT_EVENT",
      connectedAccountId: "ca_foreign",
      triggerConfig: {},
    }),
    ComposioOwnershipError,
  );
  assert.deepEqual(transport.requests.map((req) => req.method), ["GET"]);
});

// ---- retry policy -------------------------------------------------------

test("GET retries on 429 with at most 2 retries, then succeeds", async () => {
  const { transport, client } = makeClient();
  transport.respond(
    { status: 429, json: null },
    { status: 429, json: null },
    accountPayload(USER_A, "ca_1"),
  );
  const account = await client.getConnectedAccount("ca_1", USER_A);
  assert.equal(account.id, "ca_1");
  assert.equal(transport.requests.length, 3); // initial + 2 retries
});

test("GET gives up after 2 retries and surfaces the API error", async () => {
  const { transport, client } = makeClient();
  transport.respond(
    { status: 500, json: null },
    { status: 500, json: null },
    { status: 500, json: null },
    { status: 200, json: {} }, // must never be reached
  );
  await assert.rejects(
    client.getConnectedAccount("ca_1", USER_A),
    (error: unknown) => error instanceof ComposioApiError && error.status === 500,
  );
  assert.equal(transport.requests.length, 3);
});

test("GET retries a timeout", async () => {
  const { transport, client } = makeClient();
  transport.respond(
    new ComposioTimeoutError("/connected_accounts/ca_1", 5),
    accountPayload(USER_A, "ca_1"),
  );
  const account = await client.getConnectedAccount("ca_1", USER_A);
  assert.equal(account.id, "ca_1");
  assert.equal(transport.requests.length, 2);
});

test("POST 429 does NOT retry", async () => {
  const { transport, client } = makeClient();
  transport.respond({ status: 429, json: null });
  await assert.rejects(
    client.createSession(USER_A, { toolkits: ["github"] }),
    (error: unknown) => error instanceof ComposioApiError && error.status === 429,
  );
  assert.equal(transport.requests.length, 1);
});

test("execute POST 5xx does NOT retry", async () => {
  const { transport, client } = makeClient();
  transport.respond(accountPayload(USER_A, "ca_1"), { status: 503, json: null });
  await assert.rejects(
    client.executeTool({
      userId: USER_A,
      toolSlug: "GITHUB_GET_A_REPOSITORY",
      connectedAccountId: "ca_1",
      arguments: {},
    }),
    (error: unknown) => error instanceof ComposioApiError && error.status === 503,
  );
  // One GET (ownership) + exactly one POST — no replayed execution.
  assert.deepEqual(transport.requests.map((req) => req.method), ["GET", "POST"]);
});

// ---- session factory ----------------------------------------------------

test("createPersonalSession sends multi-account, explicit selection, workbench off, and every non-blocked toolkit", async () => {
  const { transport, client } = makeClient();
  transport.respond({
    status: 200,
    json: {
      session_id: "sess_42",
      mcp: { url: "https://mcp.composio.example/secret", headers: { authorization: "nope" } },
    },
  });

  const result = await createPersonalSession(client, {
    userId: USER_A,
    runtimeId: "3a1c2f60-0000-4000-8000-000000000001",
    // dropbox/asana are uncatalogued, which no longer means refused: the
    // session enables them and the per-tool policy decides at execution time.
    toolkits: ["github", "dropbox", "asana"],
  });

  const body = transport.requests[0].body as Record<string, unknown>;
  assert.equal(body.user_id, USER_A);
  assert.deepEqual(body.toolkits, { enable: ["asana", "dropbox", "github"] });
  assert.deepEqual(body.multi_account, { enable: true, require_explicit_selection: true });
  // Verified 2026-08-26: `workbench` is the real remote-execution knob; the
  // docs-era `sandbox` key is silently stripped by the API.
  assert.deepEqual(body.workbench, { enable: false });
  assert.ok(!("sandbox" in body));
  assert.ok(!("session_preset" in body)); // search meta-tools stay enabled

  // Only the session id comes back — never the MCP url or headers.
  assert.deepEqual(result, { sessionId: "sess_42" });
  assert.ok(!JSON.stringify(result).includes("mcp.composio.example"));
});

test("createPersonalSession fails closed when every toolkit is blocked", async () => {
  // Uncatalogued toolkits are allowed through now, so the fail-closed case is
  // an explicitly blocked one — that is the list that still says no.
  const { transport, client } = makeClient();
  const blockedCatalog: ToolPolicyEntry[] = [
    {
      toolkit: "dropbox",
      tool: "DROPBOX_LIST_FILES",
      version: "v1",
      decision: "blocked",
      maxOutputBytes: 1024,
      argumentRules: { allow: [] },
    },
  ];
  await assert.rejects(
    createPersonalSession(
      client,
      {
        userId: USER_A,
        runtimeId: "3a1c2f60-0000-4000-8000-000000000001",
        toolkits: ["dropbox"],
      },
      blockedCatalog,
    ),
    /blocked/,
  );
  assert.equal(transport.requests.length, 0); // no session was ever requested
});

test("createPersonalSession rejects a non-derived user id", async () => {
  const { client, transport } = makeClient();
  await assert.rejects(
    createPersonalSession(client, {
      userId: "admin@example.com",
      runtimeId: "3a1c2f60-0000-4000-8000-000000000001",
      toolkits: ["github"],
    }),
    /cmp_p_/,
  );
  assert.equal(transport.requests.length, 0);
});

test("catalogToolkitSlugs reflects only non-blocked catalog entries", () => {
  const slugs = catalogToolkitSlugs();
  assert.ok(slugs.has("github"));
  assert.ok(slugs.has("gmail")); // in the catalog since the 2026-08-25 expansion
  assert.ok(!slugs.has("dropbox"));
});

// ---- session id encryption ----------------------------------------------

test("encryptSessionId/decryptSessionId roundtrip", () => {
  const ciphertext = encryptSessionId(SALT, "sess_secret_1");
  assert.equal(decryptSessionId(SALT, ciphertext), "sess_secret_1");
});

test("ciphertext never contains the plaintext and differs between calls", () => {
  const first = encryptSessionId(SALT, "sess_secret_1");
  const second = encryptSessionId(SALT, "sess_secret_1");
  assert.notEqual(first, "sess_secret_1");
  assert.ok(!first.includes("sess_secret_1"));
  assert.notEqual(first, second); // random IV per call
  assert.equal(decryptSessionId(SALT, second), "sess_secret_1");
});

test("tampered ciphertext fails authentication", () => {
  const ciphertext = encryptSessionId(SALT, "sess_secret_1");
  const parts = ciphertext.split(".");
  // Flip one character inside the ciphertext segment.
  const body = parts[2];
  parts[2] = (body[0] === "A" ? "B" : "A") + body.slice(1);
  assert.throws(() => decryptSessionId(SALT, parts.join(".")), /authentication|malformed/);
  // Truncated / garbage inputs also throw, never partially decrypt.
  assert.throws(() => decryptSessionId(SALT, "v1.garbage"));
  assert.throws(() => decryptSessionId(SALT, ""));
});

test("decryption requires the same salt-derived key", () => {
  const ciphertext = encryptSessionId(SALT, "sess_secret_1");
  const otherSalt = "another-salt-0123456789-0123456789-0123456789";
  assert.throws(() => decryptSessionId(otherSalt, ciphertext), /authentication/);
});

test("encryption refuses a short salt", () => {
  assert.throws(() => encryptSessionId("short", "sess_1"), /32/);
  assert.throws(() => decryptSessionId("short", "v1.a.b.c"), /32/);
});
