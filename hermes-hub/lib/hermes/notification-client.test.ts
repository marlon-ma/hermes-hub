import assert from "node:assert/strict";
import test from "node:test";
import { markNotificationsRead, saveNotificationRule } from "./notification-client.ts";

test("notification changes cannot report success on an HTTP failure", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Your session expired." }, { status: 401 }));
  await assert.rejects(markNotificationsRead(), /session expired/);
  await assert.rejects(saveNotificationRule({ enabled: false }), /session expired/);
});

test("notification changes require a confirmed successful response and handle non JSON errors", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("Bad gateway", { status: 502 }));
  await assert.rejects(markNotificationsRead(), /could not be saved/);
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  assert.ok(Date.parse(await markNotificationsRead()) > 0);
  await saveNotificationRule({ enabled: false });
});
