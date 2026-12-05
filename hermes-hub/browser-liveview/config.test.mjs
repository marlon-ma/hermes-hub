import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("public proxy has no route to raw Steel and the authenticated gateway is fully wired", async () => {
  const config = await readFile(new URL("../infra/browser/nginx.liveview.conf", import.meta.url), "utf8");
  const compose = await readFile(new URL("../infra/browser/compose.liveview.yaml", import.meta.url), "utf8");
  const install = await readFile(new URL("../infra/browser/enable-liveview.sh", import.meta.url), "utf8");
  const control = await readFile(new URL("../lib/hermes/browser-control.ts", import.meta.url), "utf8");
  assert.doesNotMatch(config, /proxy_pass http:\/\/steel:/);
  assert.match(config, /proxy_pass http:\/\/liveview-gateway:8081/);
  assert.match(config, /access_log off/);
  for (const name of ["BROWSER_LIVEVIEW_SECRET", "BROWSER_HUB_ORIGIN", "BROWSER_PUBLIC_VIEW_BASE_URL"]) assert.ok(compose.includes(name));
  assert.match(compose, /context: ..\/..\/browser-liveview/);
  assert.match(install, /live-view secrets must match/);
  assert.match(control, /`\/api\/browser\/sessions\/\$\{session.id\}\/live-view`/);
  assert.doesNotMatch(control, /liveViewReference: session.live_view_reference,/);
});
