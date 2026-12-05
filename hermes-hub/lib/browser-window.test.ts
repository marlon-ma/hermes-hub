import assert from "node:assert/strict";
import test from "node:test";
import { clampBrowserWindow, defaultBrowserWindow, resizeBrowserWindow, readBrowserWindow } from "./browser-window.ts";

test("window stays reachable after a large display becomes a phone", () => {
  const rect = clampBrowserWindow({ x: 1100, y: 700, width: 700, height: 500 }, { width: 390, height: 600 });
  assert.ok(rect.x >= 8 && rect.y >= 8);
  assert.ok(rect.x + rect.width <= 382 && rect.y + rect.height <= 592);
});
test("resize holds the opposite corner and obeys minimum size and viewport edges", () => {
  const rect = { x: 200, y: 100, width: 600, height: 450 };
  const viewport = { width: 1200, height: 900 };
  const west = resizeBrowserWindow(rect, 'sw', 100, 80, viewport);
  assert.equal(west.x + west.width, 800);
  assert.equal(west.height, 530);
  const small = resizeBrowserWindow(rect, 'se', -2000, -2000, viewport);
  assert.equal(small.width, 320); assert.equal(small.height, 260);
  const large = resizeBrowserWindow(rect, 'se', 2000, 2000, viewport);
  assert.ok(large.x + large.width <= 1192 && large.y + large.height <= 892);
});
test("stored preferences fail safely and contain geometry only", () => {
  const viewport = { width: 1280, height: 800 };
  for (const input of ['invalid', 'null', '{}', '{"x":"1","y":0,"width":600,"height":400}']) {
    assert.deepEqual(readBrowserWindow(input, viewport), defaultBrowserWindow(viewport));
  }
  assert.deepEqual(readBrowserWindow('{"x":10,"y":20,"width":600,"height":400}', viewport), {x:10,y:20,width:600,height:400});
});
