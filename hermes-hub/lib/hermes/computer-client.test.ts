import assert from "node:assert/strict";
import test from "node:test";
import { disconnectComputer, requestCompanionNotification } from "./computer-client.ts";

test("companion preview interest is distinguished from an actual subscription", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true, preview: true }));
  assert.equal(await requestCompanionNotification(), "preview");
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  assert.equal(await requestCompanionNotification(), "recorded");
});

test("computer actions propagate network and HTTP failures without reporting completion", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(requestCompanionNotification(), /could not be recorded/);
  await assert.rejects(disconnectComputer("device"), /could not be disconnected/);
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Session expired" }, { status: 401 }));
  await assert.rejects(disconnectComputer("device"), /Session expired/);
});

test("malformed successful responses do not confirm interest or disconnect", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false }));
  await assert.rejects(requestCompanionNotification(), /could not be recorded/);
  await assert.rejects(disconnectComputer("device"), /could not be disconnected/);
});
