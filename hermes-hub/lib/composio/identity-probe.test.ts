import assert from "node:assert/strict";
import test from "node:test";

import type { ExecuteToolInput, ExecuteToolResult } from "./client.ts";
import { IDENTITY_TOOLS, extractIdentityHint, probeProviderHint } from "./identity-probe.ts";
import { PERSONAL_TOOL_POLICY_CATALOG } from "./policy-catalog.ts";
import { evaluateToolPolicy } from "./policy.ts";

const ACCOUNT = "ca_probe";
const USER = "cmp_p_probe";

class FakeClient {
  calls: ExecuteToolInput[] = [];
  result: ExecuteToolResult = { successful: true, data: null, error: null };
  throws: Error | null = null;

  async executeTool(input: ExecuteToolInput): Promise<ExecuteToolResult> {
    this.calls.push(input);
    if (this.throws) throw this.throws;
    return this.result;
  }
}

// ---- The safety property this whole file exists to hold -----------------

test("every identity tool is a read under the policy the broker enforces", () => {
  for (const [toolkit, tool] of Object.entries(IDENTITY_TOOLS)) {
    const decision = evaluateToolPolicy(PERSONAL_TOOL_POLICY_CATALOG, {
      toolkit,
      tool,
      version: "20260815_00",
      connectedAccountId: ACCOUNT,
      args: {},
    });
    assert.equal(decision.kind, "allowed", `${tool} is not allowed`);
    assert.equal(
      decision.kind === "allowed" ? decision.risk : null,
      "read",
      `${tool} is not a read — an identity probe must never write`,
    );
  }
});

test("identity tool slugs are toolkit-prefixed, so no map entry can point at another app", () => {
  for (const [toolkit, tool] of Object.entries(IDENTITY_TOOLS)) {
    assert.ok(
      tool.startsWith(`${toolkit.toUpperCase()}_`),
      `${tool} does not belong to ${toolkit}`,
    );
  }
});

// ---- Extraction ---------------------------------------------------------

test("reads the Gmail profile address", () => {
  assert.equal(
    extractIdentityHint({ emailAddress: "user@example.com", messagesTotal: 4210 }),
    "user@example.com",
  );
});

test("reads a GitHub login when there is no address", () => {
  assert.equal(extractIdentityHint({ login: "marlon-damn", id: 12345 }), "marlon-damn");
});

test("reads through Composio's response wrappers", () => {
  assert.equal(
    extractIdentityHint({ data: { response_data: { emailAddress: "a@b.com" } } }),
    "a@b.com",
  );
});

test("reads the address Drive nests under user", () => {
  assert.equal(
    extractIdentityHint({ user: { displayName: "Marlon", emailAddress: "m@stack.co" } }),
    "m@stack.co",
  );
});

test("prefers an address over a handle when a payload carries both", () => {
  // An owner recognizes their own address faster than a login chosen years ago.
  assert.equal(extractIdentityHint({ login: "handle", email: "real@stack.co" }), "real@stack.co");
});

test("prefers the shallower value when the same key appears twice", () => {
  // Deeper `email` keys belong to org owners and message authors, not the
  // caller — showing one as "your account" would be a lie they cannot check.
  assert.equal(
    extractIdentityHint({ email: "mine@stack.co", owner: { email: "someone.else@stack.co" } }),
    "mine@stack.co",
  );
});

test("ignores strings under keys that do not name the caller", () => {
  assert.equal(extractIdentityHint({ subject: "Lunch?", snippet: "see you at n@oon" }), null);
});

test("returns null for payloads with nothing usable", () => {
  for (const payload of [null, undefined, "a string", 42, [], {}, { email: "   " }]) {
    assert.equal(extractIdentityHint(payload), null);
  }
});

test("a deeply nested identity beyond the walk bound is simply not found", () => {
  let payload: Record<string, unknown> = { email: "deep@stack.co" };
  for (let i = 0; i < 12; i += 1) payload = { nested: payload };
  assert.equal(extractIdentityHint(payload), null);
});

test("an enormous payload terminates instead of spinning", () => {
  const wide: Record<string, unknown> = {};
  for (let i = 0; i < 5_000; i += 1) wide[`k${i}`] = { deeper: { value: i } };
  assert.equal(extractIdentityHint(wide), null);
});

// ---- The probe ----------------------------------------------------------

test("probes the right tool for the toolkit and returns the hint", async () => {
  const client = new FakeClient();
  client.result = { successful: true, data: { emailAddress: "user@example.com" }, error: null };
  const hint = await probeProviderHint(client, {
    composioUserId: USER,
    connectedAccountId: ACCOUNT,
    toolkitSlug: "gmail",
  });
  assert.equal(hint, "user@example.com");
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].toolSlug, "GMAIL_GET_PROFILE");
  assert.equal(client.calls[0].userId, USER);
  assert.equal(client.calls[0].connectedAccountId, ACCOUNT);
  assert.deepEqual(client.calls[0].arguments, {});
});

test("a toolkit with no identity tool makes no call at all", async () => {
  const client = new FakeClient();
  const hint = await probeProviderHint(client, {
    composioUserId: USER,
    connectedAccountId: ACCOUNT,
    toolkitSlug: "somethingelse",
  });
  assert.equal(hint, null);
  assert.equal(client.calls.length, 0);
});

test("an unsuccessful tool result yields no hint", async () => {
  const client = new FakeClient();
  client.result = { successful: false, data: { emailAddress: "a@b.com" }, error: "missing scope" };
  assert.equal(
    await probeProviderHint(client, {
      composioUserId: USER,
      connectedAccountId: ACCOUNT,
      toolkitSlug: "gmail",
    }),
    null,
  );
});

test("a thrown provider error is swallowed, never rethrown", async () => {
  // The connect must survive a probe failure: an app the owner cannot name is
  // a worse experience, but a connect that fails for a cosmetic reason is worse.
  const client = new FakeClient();
  client.throws = new Error("provider unreachable");
  assert.equal(
    await probeProviderHint(client, {
      composioUserId: USER,
      connectedAccountId: ACCOUNT,
      toolkitSlug: "github",
    }),
    null,
  );
});
