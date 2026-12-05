import assert from "node:assert/strict";
import test from "node:test";
import { browserViewAccessAllowed, browserViewCanControl, mintBrowserViewTicket, verifyBrowserViewTicket } from "./browser-live-view.ts";

const identity = { userId: "11111111-1111-4111-8111-111111111111", organizationId: "22222222-2222-4222-8222-222222222222" };
const row = { id: "33333333-3333-4333-8333-333333333333", owner_user_id: identity.userId, organization_id: identity.organizationId, provider: "steel", provider_session_id: "44444444-4444-4444-8444-444444444444", status: "takeover", expires_at: new Date(200_000).toISOString() };
const secret = "fixture-only-".repeat(4);

test("live view requires the exact owner, organization and active unexpired Steel session", () => {
  assert.equal(browserViewAccessAllowed(row, identity, 100_000), true);
  for (const changed of [null, { ...row, owner_user_id: row.id }, { ...row, organization_id: row.id }, { ...row, status: "completed" }, { ...row, expires_at: "invalid" }, { ...row, expires_at: new Date(99_000).toISOString() }, { ...row, provider: "agent_browser" }, { ...row, provider_session_id: null }]) {
    assert.equal(browserViewAccessAllowed(changed, identity, 100_000), false);
  }
});

test("live view tickets bind a subject, expire quickly and reject tampering or another secret", () => {
  const token = mintBrowserViewTicket({ sessionId: row.id, ...identity }, secret, 100_000);
  assert.equal(verifyBrowserViewTicket(token, secret, 101_000)?.sid, row.id);
  assert.equal(verifyBrowserViewTicket(token, secret, 160_000), null);
  assert.equal(verifyBrowserViewTicket(token + "x", secret, 101_000), null);
  assert.equal(verifyBrowserViewTicket(token, "different-".repeat(4), 101_000), null);
  assert.equal(verifyBrowserViewTicket("malformed", secret, 101_000), null);
  assert.throws(() => mintBrowserViewTicket({ sessionId: row.id, ...identity }, "short", 100_000));
});

test("live view input is enabled only after takeover is current and still desired", () => {
  assert.equal(browserViewCanControl({ status: "takeover", desired_state: "takeover" }), true);
  for (const status of ["running", "paused", "starting", "completed"]) assert.equal(browserViewCanControl({ status, desired_state: "takeover" }), false);
  for (const desired_state of ["running", "paused", "cancelled"]) assert.equal(browserViewCanControl({ status: "takeover", desired_state }), false);
});
