import { expect, test, type Page } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires a local preview server");

const room = (name: string) => ({ roomId: name.toLowerCase(), name, status: "active", members: [
  { memberId: "librarian", profile: "librarian", handle: "librarian", displayName: "Librarian" },
  { memberId: "analyst", profile: "analyst", handle: "analyst", displayName: "Analyst" },
], latestSeq: 0, createdAt: 1, disbanded: false });

async function openRoom(page: Page, name: string) {
  await page.getByRole("button", { name: "New room", exact: true }).click();
  await page.getByRole("textbox", { name: "Room name", exact: true }).fill(name);
  await page.getByRole("checkbox", { name: /Librarian/ }).check();
  await page.getByRole("checkbox", { name: /Analyst/ }).check();
  await page.getByRole("button", { name: "Open room", exact: true }).click();
}

async function mockAgentRooms(page: Page) {
  await page.route("**/api/agents/rooms?*", (route) => route.fulfill({ json: { room: room(route.request().postDataJSON().name) } }));
  await page.route("**/api/agents/rooms/*", (route) => {
    if (route.request().method() === "POST") return route.fulfill({ json: {} });
    const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
    return route.fulfill({ json: { room: room(id === "alpha" ? "Alpha" : "Beta"), events: [], cursor: 0, latestSeq: 0, hasMore: false } });
  });
}

test("each architecture chapter points to its own neighbors", async ({ page }) => {
  await page.goto("/system/architecture");
  const second = page.locator("#sec-1 .arch-doc-pager");
  await expect(second.getByRole("link", { name: /Previous/ })).toHaveAttribute("href", "#sec-0");
  await expect(second.getByRole("link", { name: /Next/ })).toHaveAttribute("href", "#sec-2");
  const last = page.locator(".arch-doc-section").last();
  await expect(last.locator(".arch-doc-pager").getByRole("link", { name: /Next/ })).toHaveCount(0);
});

test("agent room read failure offers a working retry", async ({ page }) => {
  await mockAgentRooms(page);
  let failing = true;
  await page.route("**/api/agents/rooms/alpha?*", (route) => failing
    ? route.fulfill({ status: 503, json: { error: "Room temporarily offline" } })
    : route.fallback());
  await page.goto("/agents/rooms");
  await openRoom(page, "Alpha");
  await expect(page.locator(".agent-rooms-room").getByRole("alert")).toContainText("Room temporarily offline");
  failing = false;
  await page.locator(".agent-rooms-room").getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
});

test("sending in another agent room preserves this room's draft and composer", async ({ page }) => {
  await mockAgentRooms(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let received = false;
  await page.route("**/api/agents/rooms/alpha?*", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    received = true;
    await held;
    await route.fulfill({ json: {} });
  });
  await page.goto("/agents/rooms");
  await openRoom(page, "Alpha");
  await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await openRoom(page, "Beta");
  const input = page.getByRole("textbox", { name: "Say something to the room", exact: true });
  await input.fill("Beta draft stays here");
  await page.locator(".agent-rooms-item").filter({ hasText: "Alpha" }).click();
  await input.fill("Alpha message");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => received).toBe(true);
  await page.locator(".agent-rooms-item").filter({ hasText: "Beta" }).click();
  try {
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("Beta draft stays here");
  } finally { release(); }
  await expect(input).toHaveValue("Beta draft stays here");
  await page.locator(".agent-rooms-item").filter({ hasText: "Alpha" }).click();
  await expect(input).toHaveValue("");
});

test("shared room preserves a rejected draft and exposes read failures", async ({ page }) => {
  await page.route("**/api/rooms/room-hq-preview", (route) => route.fulfill({ status: 503, json: { error: "Room history unavailable" } }));
  await page.route("**/api/rooms/room-hq-preview/messages", (route) => route.fulfill({ status: 429, json: { error: "Try again shortly" } }));
  await page.goto("/rooms?room=room-hq-preview");
  const input = page.getByRole("textbox", { name: "Message Ask Stack HQ" });
  await input.fill("Keep this draft");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Try again shortly" })).toBeVisible();
  await expect(input).toHaveValue("Keep this draft");
  await expect(page.locator(".room-message").filter({ hasText: "Keep this draft" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry room refresh", exact: true })).toBeVisible();
});

test("shared room never restores an accepted message after its reply stream fails", async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.fetch;
    let accepted = false;
    window.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/rooms/room-hq-preview/messages") && init?.method === "POST") {
        accepted = true;
        const stream = new ReadableStream({ start(controller) { setTimeout(() => controller.error(new Error("Reply disconnected")), 100); } });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.endsWith("/api/rooms/room-hq-preview")) return Response.json({ messages: accepted ? [{ id: "persisted", content: "Accepted message", role: "user", status: "complete", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sensitiveDataDetected: false }] : [] });
      return original(input, init);
    };
  });
  await page.goto("/rooms?room=room-hq-preview");
  const input = page.getByRole("textbox", { name: "Message Ask Stack HQ" });
  await input.fill("Accepted message");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator(".room-chat").getByRole("alert")).toContainText("Your message was received");
  await expect(input).toHaveValue("");
  await expect(page.locator(".room-message").filter({ hasText: "Accepted message" })).toHaveCount(1);
});

test("Chinese composition Enter does not submit either kind of room", async ({ page }) => {
  await mockAgentRooms(page);
  let sends = 0;
  await page.route("**/api/agents/rooms/alpha?*", (route) => {
    if (route.request().method() === "POST") { sends++; return route.fulfill({ json: {} }); }
    return route.fallback();
  });
  await page.goto("/agents/rooms");
  await openRoom(page, "Alpha");
  const agentInput = page.getByRole("textbox", { name: "Say something to the room" });
  await agentInput.fill("正在输入");
  await agentInput.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await expect(agentInput).toHaveValue("正在输入");
  await page.route("**/api/rooms/room-hq-preview/messages", (route) => { sends++; return route.fulfill({ json: {} }); });
  await page.goto("/rooms?room=room-hq-preview");
  const sharedInput = page.getByRole("textbox", { name: "Message Ask Stack HQ" });
  await sharedInput.fill("正在输入");
  await sharedInput.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  await expect(sharedInput).toHaveValue("正在输入");
  expect(sends).toBe(0);
});

test("closing one agent room does not deselect another room", async ({ page }) => {
  await mockAgentRooms(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let received = false;
  await page.route("**/api/agents/rooms/alpha?*", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    received = true;
    await held;
    await route.fulfill({ json: {} });
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/agents/rooms");
  await openRoom(page, "Alpha");
  await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
  await openRoom(page, "Beta");
  await page.locator(".agent-rooms-item").filter({ hasText: "Alpha" }).click();
  await page.getByRole("button", { name: "Close room", exact: true }).click();
  await expect.poll(() => received).toBe(true);
  await page.locator(".agent-rooms-item").filter({ hasText: "Beta" }).click();
  release();
  await expect(page.locator(".agent-rooms-item").filter({ hasText: "Alpha" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Beta", exact: true })).toBeVisible();
});

test("Company Brain failed saves preserve configuration and notes", async ({ page }) => {
  await page.route("**/api/company-brain/config", (route) => route.abort("failed"));
  await page.goto("/company-settings");
  await expect(page.getByRole("heading", { name: "Company Brain", exact: true })).toBeVisible({ timeout: 5000 });
  await page.getByRole("button", { name: /Thorough/ }).click();
  await page.getByRole("textbox", { name: "Change note" }).fill("Keep this change note");
  await page.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(page.locator(".company-settings-message")).toHaveAttribute("role", "alert");
  await expect(page.locator(".company-settings-message")).toContainText(/could not|fetch/i);
  await expect(page.getByRole("textbox", { name: "Change note" })).toHaveValue("Keep this change note");
  await expect(page.getByRole("button", { name: /Thorough/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Apply changes", exact: true })).toBeEnabled();
});

// Company settings render one section at a time (ManagementTabs), so each
// test opens the section that owns the control it exercises via ?section=.
test("Company Brain token dialog supports Escape, restores focus and clears secrets", async ({ page }) => {
  await page.goto("/company-settings?section=sources");
  const connect = page.getByRole("button", { name: "Connect GitHub", exact: true });
  await expect(connect).toBeVisible({ timeout: 5000 });
  await connect.click();
  await page.getByRole("textbox", { name: "Access token" }).fill("test-only-secret-never-submitted");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(connect).toBeFocused();
  await connect.click();
  await expect(page.getByRole("textbox", { name: "Access token" })).toHaveValue("");
});

test("company usage read failure stays visible and recovers through Retry", async ({ page }) => {
  let failing = true;
  await page.route("**/api/usage/model?scope=company&members=1", (route) => route.fulfill(failing
    ? { status: 503, json: { error: "Usage offline" } }
    : { json: { month: "2026-09", requests: 0, members: [], estCostUsd: 0, approximate: false } }));
  await page.goto("/company-settings?section=usage");
  const usage = page.locator(":is(.panel, .ui-panel)").filter({ has: page.getByText("Model usage", { exact: true }) });
  await expect(usage.getByRole("alert")).toContainText("Usage could not be loaded");
  failing = false;
  await usage.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(usage).toContainText("No usage yet");
});

test("company status failures do not look like a stale snapshot or an idle mining job", async ({ page }) => {
  let failing = true;
  await page.route("**/api/company-brain/health", (route) => route.fulfill(failing
    ? { status: 503, json: { error: "Health offline" } }
    : { json: { health: { refreshedAt: new Date().toISOString(), fileCount: 3, manifestSha: "abc" } } }));
  await page.route("**/api/company-brain/bootstrap", (route) => route.fulfill(failing
    ? { status: 503, json: { error: "Job offline" } }
    : { json: { job: { id: "job", status: "queued", result: {} }, drafted: 0 } }));
  await page.goto("/company-settings?section=knowledge");
  const base = page.locator(".company-summary-card").filter({ has: page.getByText("Company Base", { exact: true }) });
  await expect(base).toContainText("Status unavailable");
  await expect(base).not.toContainText("Stale");
  await expect(page.getByRole("button", { name: "Start mining", exact: true })).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "Mining status could not be loaded" })).toBeVisible();
  failing = false;
  await page.getByRole("button", { name: "Retry Company Base status" }).click();
  await page.getByRole("button", { name: "Retry mining status" }).click();
  await expect(base).toContainText("Healthy");
  await expect(page.getByText("Mining… queued with the Company Brain.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start mining", exact: true })).toBeDisabled();
});

test("secondary pages and token dialog fit a narrow viewport", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAgentRooms(page);
  for (const [name, path] of [["company", "/company-settings"], ["agent-rooms", "/agents/rooms"], ["shared-rooms", "/rooms?room=room-hq-preview"], ["architecture", "/system/architecture"]]) {
    await page.goto(path);
    if (name === "agent-rooms") {
      await openRoom(page, "Alpha");
      await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
    }
    await expect(page.locator("main")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), name).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`${name}-mobile.png`) });
  }
  await page.goto("/company-settings?section=sources");
  await page.getByRole("button", { name: "Connect GitHub", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844).toBeTruthy();
  await page.screenshot({ path: testInfo.outputPath("company-token-mobile.png") });
});
