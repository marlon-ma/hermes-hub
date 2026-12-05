import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_BROWSER_PROGRESS !== "true", "Requires the isolated local preview server");
test.beforeEach(async ({ page, baseURL }) => {
  if (!baseURL || !["127.0.0.1", "localhost"].includes(new URL(baseURL).hostname)) throw new Error("Browser progress fixtures require a loopback server");
  await page.route("**/api/**", (route) => route.request().method() === "GET"
    ? route.continue()
    : route.fulfill({ status: 409, json: { error: "Fixture rejected an unmocked mutation" } }));
});

test("tool stages and deltas appear before completion; parallel calls, model wait and Stop remain distinct", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    const nativeFetch = window.fetch;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const fixture = {
      emit(event: string, payload: Record<string, unknown>) { controller.enqueue(encoder.encode(`event: ${event}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`)); },
      splitDelta() {
        controller.enqueue(encoder.encode('event: assistant.delta\r\ndata: {"delta":"The browser is inspecting the page."}\r\n\r'));
        controller.enqueue(encoder.encode('\n'));
      },
      stopped: false,
    };
    Object.assign(window, { browserProgressFixture: fixture });
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.origin);
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/hermes/chat" && method === "POST") {
        return new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.pathname.startsWith("/api/hermes/chat/") && method === "DELETE") {
        fixture.stopped = true;
        fixture.emit("run.cancelled", { run_id: "run-fixture" });
        controller.close();
        return Response.json({ state: "uncertain", executorStopped: true }, { status: 409 });
      }
      if (url.pathname.startsWith("/api/hermes/chat/") && method === "GET") {
        return Response.json({ commandId: url.pathname.split("/").at(-1), state: fixture.stopped ? "uncertain" : "running" });
      }
      return nativeFetch(input, init);
    };
  });
  await page.route("**/api/approvals?*", (route) => route.fulfill({ json: { approvals: [] } }));
  await page.route("**/api/hermes/conversations/*", (route) => route.fulfill({ json: { messages: [], workspaceMode: "personal" } }));
  await page.goto("/home?workspace=personal");
  await page.locator(".conversation-item", { hasText: "Weekly ops report draft" }).click();
  await page.getByRole("textbox", { name: "Ask Saad", exact: true }).fill("Inspect the fixture browser");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeVisible();
  const emit = async (event: string, payload: Record<string, unknown>) => page.evaluate(({ event, payload }) => {
    (window as unknown as { browserProgressFixture: { emit: (event: string, payload: Record<string, unknown>) => void } }).browserProgressFixture.emit(event, payload);
  }, { event, payload });
  await emit("tool.started", { tool_name: "browser_execute", tool_call_id: "call-a", args: { action: "navigate", url: "https://example.com/path?secret=hidden" } });
  await expect(page.locator(".runtime-line")).toContainText("Opening a page · example.com", { timeout: 1000 });
  await emit("tool.started", { tool_name: "browser_execute", tool_call_id: "call-b", args: { action: "extract" } });
  await emit("tool.completed", { tool_name: "browser_execute", tool_call_id: "call-a" });
  await expect(page.locator(".runtime-line")).toContainText("Reading the page", { timeout: 1000 });
  await expect(page.getByRole("button", { name: /2 runtime tools · 1 finished/ })).toBeVisible();
  await emit("tool.completed", { tool_name: "browser_execute", tool_call_id: "call-b" });
  await emit("model.started", { request_id: "request-fixture" });
  await page.clock.fastForward(110_000);
  await expect(page.locator(".runtime-line")).toContainText("Waiting for the model response · 110s", { timeout: 1000 });
  await page.evaluate(() => (window as unknown as { browserProgressFixture: { splitDelta: () => void } }).browserProgressFixture.splitDelta());
  await expect(page.getByText("The browser is inspecting the page.", { exact: true })).toBeVisible({ timeout: 1000 });
  await page.getByRole("button", { name: "Request stop", exact: true }).click();
  await expect(page.getByText("Execution stopped · effects need review", { exact: true })).toBeVisible();
  await expect(page.getByText("The browser is inspecting the page.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "I checked", exact: true })).toBeVisible();
});

test("session labels report length at the field, retain failed submissions, and point to the Agent chat", async ({ page }) => {
  await page.goto("/browser");
  await page.getByRole("button", { name: "Start a session", exact: true }).click();
  const form = page.locator("form", { has: page.getByRole("heading", { name: "Create a browser session", exact: true }) });
  const label = form.getByRole("textbox", { name: "Session label", exact: true });
  const domain = form.getByRole("textbox", { name: "Domain", exact: true });
  await domain.fill("example.com");
  await label.fill("a".repeat(161));
  await form.getByRole("button", { name: "Request secure session" }).click();
  await expect(form.getByRole("alert")).toHaveText("Session label must be 160 characters or fewer.");
  await expect(label).toHaveValue("a".repeat(161));
  await expect(domain).toHaveValue("example.com");
  await page.route("**/api/browser/sessions", (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 403, json: { error: "Fixture: session unavailable" } }) : route.continue());
  await label.fill("Search session");
  await form.getByRole("button", { name: "Request secure session" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Fixture: session unavailable" })).toBeVisible();
  await expect(label).toHaveValue("Search session");
  await expect(domain).toHaveValue("example.com");
  await expect(form.getByRole("link", { name: /^Open .+ chat$/ })).toHaveAttribute("href", /^\/agents\//);
});
