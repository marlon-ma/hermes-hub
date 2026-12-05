import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires an isolated local fixture server");

test("agent search, connection review, and layout controls work together", async ({ page }) => {
  await page.goto("/agents");
  const cards = page.locator(".agent-card");
  const total = await cards.count();
  expect(total).toBeGreaterThan(2);
  await expect(page.getByRole("button", { name: "List view", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("searchbox", { name: "Find an agent" }).fill("no-matching-agent-4821");
  await expect(page.getByRole("heading", { name: "No agents match this view" })).toBeVisible();
  await page.getByRole("button", { name: "Show all agents", exact: true }).click();
  await expect(cards).toHaveCount(total);
  await page.getByRole("button", { name: /^To review / }).click();
  await expect(cards.filter({ hasText: "Needs connection" })).not.toHaveCount(0);
  await page.getByRole("searchbox", { name: "Find an agent" }).fill("Support");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("Needs connection");
  await page.getByRole("button", { name: "Card view", exact: true }).click();
  await expect(page.locator('[data-view="grid"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "Card view", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("memory sections support keyboard navigation and preserve a filtered library", async ({ page }) => {
  await page.goto("/memory");
  const current = page.getByRole("tab", { name: "Current memory", exact: true });
  const library = page.getByRole("tab", { name: "Memory library", exact: true });
  const archive = page.getByRole("tab", { name: "Conversation archive", exact: true });
  await expect(current).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("searchbox", { name: "Search distilled memories" })).toBeHidden();
  await current.focus();
  await current.press("ArrowRight");
  await expect(library).toBeFocused();
  await expect(library).toHaveAttribute("aria-selected", "true");
  const search = page.getByRole("searchbox", { name: "Search distilled memories" });
  await search.fill("Chinese");
  await expect(page.locator(".memory-memory-card:visible")).toHaveCount(1);
  await archive.click();
  await expect(page.getByRole("searchbox", { name: "Search your archive" })).toBeVisible();
  await archive.press("ArrowLeft");
  await expect(search).toHaveValue("Chinese");
  await expect(page.locator(".memory-memory-card:visible")).toHaveCount(1);
  await search.fill("no-matching-memory-4821");
  await expect(page.getByRole("heading", { name: "No memories match" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(page.locator(".memory-memory-card:visible")).toHaveCount(3);
  await expect(page.getByText("Showing 3 of 3 memories", { exact: true })).toBeVisible();
});

test("chat row menu owns Escape and a running reply keeps drafts and navigation independent", async ({ page }) => {
  let completed = false;
  await page.addInitScript(() => {
    const fixture = { stopRequests: 0, completed: false, finish: () => {} };
    Object.assign(window, { chatFixture: fixture });
    const nativeFetch = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.origin);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.pathname.startsWith("/api/hermes/chat/") && method === "DELETE") {
        fixture.stopRequests += 1;
        return Response.json({ state: "cancelled" });
      }
      if (url.pathname.startsWith("/api/hermes/chat/") && method === "GET") {
        return Response.json({ commandId: url.pathname.split("/").at(-1), state: fixture.completed ? "succeeded" : "running", ...(fixture.completed ? { answer: "The fixture reply is complete." } : {}) });
      }
      if (url.pathname === "/api/hermes/chat" && method === "POST") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('event: assistant.delta\ndata: {"delta":"Working on the fixture reply."}\n\n'));
            fixture.finish = () => {
              fixture.completed = true;
              controller.enqueue(encoder.encode('event: assistant.completed\ndata: {"content":"The fixture reply is complete."}\n\n'));
              controller.close();
            };
          },
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
      }
      return nativeFetch(input, init);
    };
  });
  await page.route("**/api/hermes/conversations/*", (route) => route.fulfill({ json: { workspaceMode: "personal", messages: completed && new URL(route.request().url()).pathname.endsWith("/p-1") ? [{ id: "fixture-reply", role: "assistant", content: "The fixture reply is complete." }] : [] } }));
  await page.route("**/api/approvals?*", (route) => route.fulfill({ json: { approvals: [] } }));
  await page.goto("/home?workspace=personal");
  const firstChat = page.locator(".conversation-item", { hasText: "Weekly ops report draft" });
  const secondChat = page.locator(".conversation-item", { hasText: "Follow up with the Lagos corridor team" });
  await firstChat.click();
  const titleBox = (await firstChat.locator("strong").boundingBox())!;
  const timeBox = (await firstChat.locator("small").boundingBox())!;
  expect(timeBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
  expect((await firstChat.boundingBox())!.height).toBeLessThanOrEqual(60);
  const editor = page.getByRole("textbox", { name: "Ask Saad", exact: true });
  await expect(editor).toBeEnabled();
  await editor.fill("Write a fixture reply");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeVisible();
  await editor.fill("Unsent follow-up for the first chat");
  const actions = page.getByRole("button", { name: "Actions for Weekly ops report draft", exact: true });
  await actions.click();
  await expect(page.getByRole("button", { name: "Delete conversation", exact: true })).toBeDisabled();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Go to a page" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(actions).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(actions).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeVisible();
  await expect(editor).toHaveValue("Unsent follow-up for the first chat");
  await secondChat.click();
  await expect(secondChat).toHaveAttribute("aria-current", "page");
  await expect(editor).toHaveValue("");
  await editor.fill("Independent draft in the second chat");
  completed = true;
  await page.evaluate(() => (window as unknown as { chatFixture: { finish: () => void } }).chatFixture.finish());
  await expect(firstChat).not.toContainText("Working");
  await expect(editor).toHaveValue("Independent draft in the second chat");
  await firstChat.click();
  await expect(editor).toHaveValue("Unsent follow-up for the first chat");
  await expect(page.getByText("The fixture reply is complete.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { chatFixture: { stopRequests: number } }).chatFixture.stopRequests)).toBe(0);
});

test("Agents, Memory, and Office controls fit a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ["/agents", "/memory", "/office"]) {
    await page.goto(path);
    await expect(page.locator("main")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  }
  await expect(page.getByRole("link", { name: /Agent directory Find an agent/ })).toBeVisible();
});
