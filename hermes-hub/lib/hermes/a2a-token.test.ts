import assert from "node:assert/strict";
import test from "node:test";
import { agentPathFor, bearerFrom, hashPeerToken, mintPeerToken, splitAgentPath } from "./a2a-token.ts";

test("peer tokens are prefixed, 52 chars, and stored only as a sha256", () => {
  const minted = mintPeerToken();
  assert.match(minted.token, /^a2a_[0-9a-f]{48}$/);
  assert.equal(minted.prefix, minted.token.slice(0, 10));
  assert.equal(minted.hash, hashPeerToken(minted.token));
  assert.match(minted.hash, /^[0-9a-f]{64}$/);
});

test("the bearer header is parsed strictly", () => {
  assert.equal(bearerFrom(new Request("http://x", { headers: { authorization: "Bearer abc" } })), "abc");
  assert.equal(bearerFrom(new Request("http://x", { headers: { authorization: "Basic abc" } })), null);
  assert.equal(bearerFrom(new Request("http://x")), null);
});

test("agent paths follow upstream's served-agent prefix rule", () => {
  assert.equal(agentPathFor("default"), "");
  assert.equal(agentPathFor(null), "");
  assert.equal(agentPathFor("researcher"), "/researcher");
  assert.deepEqual(splitAgentPath(["researcher", ".well-known", "agent-card.json"]), { agentPath: "/researcher", subpath: "/.well-known/agent-card.json", profile: "researcher" });
  assert.deepEqual(splitAgentPath([".well-known", "agent-card.json"]), { agentPath: "", subpath: "/.well-known/agent-card.json", profile: null });
  assert.deepEqual(splitAgentPath(undefined), { agentPath: "", subpath: "/", profile: null });
  assert.deepEqual(splitAgentPath(["health"]), { agentPath: "", subpath: "/health", profile: null });
});
