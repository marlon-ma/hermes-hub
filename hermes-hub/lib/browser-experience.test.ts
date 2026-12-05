import assert from "node:assert/strict";
import test from "node:test";
import { browserState, browserRecovery, normalizeBrowserDomain, browserPageOffset, scopedBrowserSessions, recentActionLabel, browserChatHref, correlatedBrowserSession } from "./browser-experience.ts";

test("a paused or owner-controlled browser is never described as agent working", () => {
  assert.equal(browserState("paused").label, "Paused");
  assert.equal(browserState("takeover").label, "You have control");
  assert.equal(browserState("cancelled").label, "Browser closed");
  assert.match(browserState("cancelled").hint, /chat/);
});
test("website entry accepts a URL but rejects a policy wildcard and unsafe schemes", () => {
  assert.equal(normalizeBrowserDomain("https://www.notion.so/path?q=one"), "www.notion.so");
  assert.equal(normalizeBrowserDomain("airbnb.com"), "airbnb.com");
  for (const input of ["*", "*.google.com", "", "javascript:alert(1)", "https://user:secret@site.com", "hello world"]) assert.equal(normalizeBrowserDomain(input), null);
});
test("pagination rejects unbounded and malformed offsets", () => {
  assert.equal(browserPageOffset("20"), 20);
  for (const input of ["-1", "1.5", "NaN", "999999999", "2abc"]) assert.equal(browserPageOffset(input), null);
  assert.equal(browserPageOffset(null), 0);
});
test("agent scope survives refresh; an unscoped chat cannot select an arbitrary agent session", () => {
  const sessions = [{ id: "one", installationId: "a" }, { id: "two", installationId: "b" }, { id: "three", installationId: null }];
  assert.deepEqual(scopedBrowserSessions(sessions, "a").map(s => s.id), ["one"]);
  assert.deepEqual(scopedBrowserSessions(sessions, null).map(s => s.id), ["three"]);
});
test("a truncated activity preview never claims to be a full action total", () => {
  assert.equal(recentActionLabel(10), "Latest 10 steps");
  assert.equal(recentActionLabel(0), "No recent steps loaded");
});
test("errors offer a recovery instruction without hiding diagnostic details", () => {
  assert.match(browserRecovery("Chrome did not open its debug port in time.").hint, /local browser connection/);
  assert.match(browserRecovery("unknown backend failure").hint, /try again/i);
});
test("chat links preserve agent identity without inventing a source conversation", () => {
  assert.equal(browserChatHref("abc"), "/agents/abc");
  assert.equal(browserChatHref(null), "/home?workspace=personal");
});
test("only a recorded action in the current chat can auto-select its browser", () => {
  const sessions = [{ id: "other", actions: [{ id: "x" }] }, { id: "this", actions: [{ id: "y" }] }];
  assert.equal(correlatedBrowserSession(sessions, ["y"])?.id, "this");
  assert.equal(correlatedBrowserSession(sessions, []), undefined);
  assert.equal(correlatedBrowserSession(sessions, ["missing"]), undefined);
});
