import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { sanitizeInput, steelInputMessages } from "./gateway.mjs";

test("viewer canvas mouse and keyboard input fills a real isolated browser form", { skip: process.env.HERMES_E2E_LIVEVIEW !== "true", timeout: 20_000 }, async () => {
  const { chromium } = createRequire(import.meta.url)("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const operator = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 640, height: 360 } });
    context.setDefaultTimeout(3000);
    const form = await context.newPage();
    await form.setContent('<label style="position:absolute;left:20px;top:10px">Name<input id="name" style="display:block;width:220px;height:36px"></label>');
    const cdp = await context.newCDPSession(form);
    const frame = (await form.screenshot()).toString("base64");
    const operatorContext = await operator.newContext({ viewport: { width: 640, height: 360 } });
    operatorContext.setDefaultTimeout(3000);
    const viewer = await operatorContext.newPage();
    const html = await readFile(new URL("./viewer.html", import.meta.url), "utf8");
    const script = await readFile(new URL("./viewer.js", import.meta.url), "utf8");
    await viewer.route("https://viewer.example.test/**", (route) => {
      const url = route.request().url();
      return route.fulfill({ status: 200, contentType: url.endsWith(".js") ? "text/javascript" : url.endsWith("pages") ? "application/json" : "text/html",
        body: url.endsWith(".js") ? script : url.endsWith("pages") ? JSON.stringify({ pages: [{ id: "PAGE1", title: "Fixture" }], canControl: true }) : html });
    });
    const inputs = [];
    await viewer.routeWebSocket("wss://viewer.example.test/**", (socket) => {
      socket.send(JSON.stringify({ type: "viewState", canControl: true }));
      socket.send(JSON.stringify({ data: frame, title: "Fixture" }));
      socket.onMessage(async (message) => {
        const input = JSON.parse(message);
        inputs.push(input);
        for (const native of steelInputMessages(sanitizeInput(input))) {
          if (native.type === "mouseEvent") {
            await cdp.send("Input.dispatchMouseEvent", native.event);
          } else if (native.type === "keyEvent") {
            const { keyCode, ...event } = native.event;
            await cdp.send("Input.dispatchKeyEvent", { ...event, windowsVirtualKeyCode: keyCode || 0 });
          }
        }
      });
    });
    await viewer.goto("https://viewer.example.test/view/11111111-1111-4111-8111-111111111111/");
    await viewer.waitForFunction(() => document.getElementById("screen").width === 640).catch((error) => { throw new Error(`Frame was not rendered: ${error.message}`); });
    await viewer.locator("canvas").click({ position: { x: 60, y: 46 } });
    await viewer.keyboard.type("Hermes view", { delay: 15 });
    await form.waitForFunction(() => document.getElementById("name").value === "Hermes view").catch(async (error) => { throw new Error(`Input was ${JSON.stringify(await form.locator("#name").inputValue())}, events ${JSON.stringify(inputs.slice(0, 5))}, target ${JSON.stringify(await form.evaluate(() => ({ active: document.activeElement.id, rect: document.getElementById("name").getBoundingClientRect().toJSON() })))}: ${error.message}`); });
    assert.equal(await form.locator("#name").inputValue(), "Hermes view");
    assert.ok(inputs.some((input) => input.type === "mouseEvent"));
    assert.ok(inputs.some((input) => input.type === "keyEvent"));
    await viewer.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/plain", " pasted");
      document.getElementById("screen").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data }));
    });
    await form.waitForFunction(() => document.getElementById("name").value === "Hermes view pasted");
  } finally { await browser.close(); await operator.close(); }
});
