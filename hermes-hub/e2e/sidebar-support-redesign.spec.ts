import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires an isolated local fixture server");

test("page search works with keyboard and keeps nested page navigation active", async ({ page }) => {
  await page.goto("/support");
  await page.getByRole("button", { name: "Search pages", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Go to a page" });
  const search = dialog.getByRole("textbox", { name: "Search workspace pages" });
  await expect(search).toBeFocused();
  await search.fill("workspace access");
  await expect(dialog.getByRole("link", { name: /Settings/ })).toBeVisible();
  await search.fill("impossible-page-123");
  await expect(dialog.getByRole("status")).toContainText("No pages match");
  await search.fill("settings");
  await search.press("ArrowDown");
  await expect(dialog.getByRole("link", { name: /Settings/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(dialog).toHaveCount(0);
  await page.goto("/settings/access");
  await expect(page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Settings", exact: true })).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Control+k");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(dialog).toHaveCount(0);
  await page.goto("/agents/rooms");
  await expect(page.locator("main")).toHaveAttribute("data-chat", "false");
  await expect(page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Agents", exact: true })).toHaveAttribute("aria-current", "page");
});

test("desktop sidebar reclaims content space and remembers the preference", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/support");
  const sidebar = page.getByRole("complementary", { name: "Workspace navigation" });
  const initialWidth = (await sidebar.boundingBox())!.width;
  await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await expect(page.getByRole("button", { name: "Expand sidebar", exact: true })).toBeVisible();
  expect((await sidebar.boundingBox())!.width).toBeLessThan(initialWidth / 2);
  await expect(sidebar.getByRole("link", { name: "Connections", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Expand sidebar", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  expect((await sidebar.boundingBox())!.width).toBe(initialWidth);
});

for (const width of [1280, 390]) {
  test(`original sidebar groups remain reachable with roomier spacing at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/support");
    if (width === 390) await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    const sidebar = page.getByRole("complementary", { name: "Workspace navigation" });
    const navigation = sidebar.getByRole("navigation", { name: "Main navigation" });
    await expect(navigation.locator(".nav-section-label")).toHaveText(["Workspace", "Work", "Operations", "Manage"]);
    if (width === 1280) expect((await sidebar.boundingBox())!.width).toBe(264);
    for (const link of await navigation.getByRole("link").all()) {
      await link.scrollIntoViewIfNeeded();
      await expect(link).toBeInViewport();
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    const footer = sidebar.locator(".sidebar-footer");
    await expect(footer.getByRole("link", { name: "Settings for Preview User" })).toBeInViewport();
    expect((await footer.boundingBox())!.y).toBeGreaterThanOrEqual((await navigation.boundingBox())!.y + (await navigation.boundingBox())!.height);
    // The isolated preview identity has no operator grant. Verify the protected
    // Review inbox placement separately with the signed-in operator after deploy.
    await expect(sidebar.getByRole("navigation", { name: "Review navigation" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`sidebar-restored-${width}.png`) });
    await navigation.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    if (width === 390) {
      await expect(sidebar).toBeHidden();
      await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    }
    await expect(navigation.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute("aria-current", "page");
  });
}

test("mobile search owns Escape without closing the navigation underneath", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/support");
  const trigger = page.getByRole("button", { name: "Open navigation", exact: true });
  await trigger.click();
  await page.getByRole("button", { name: "Search pages", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Go to a page" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const input = page.getByRole("searchbox", { name: "Search support conversations" });
  await input.focus();
  await page.keyboard.press("Control+k");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
});

test("edited support replies survive switching topics and temporarily excluding the case", async ({ page }) => {
  await page.route("**/api/hermes/chat", async (route) => {
    const request = route.request().postDataJSON() as { conversationId: string };
    const id = request.conversationId.replace(/^support_/, "");
    const frames = [
      ["tool.completed", { tool_name: "intercom_get_conversation", args: { conversation_id: id } }],
      ["assistant.completed", { content: "Thanks for the details. Here is the proposed reply." }],
    ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
    await route.fulfill({ contentType: "text/event-stream", body: frames });
  });
  await page.goto("/support");
  await page.locator(".support-case-row").first().click();
  await page.getByRole("button", { name: "Generate draft", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Reply draft text" });
  await expect(editor).toBeEditable();
  await editor.fill("My carefully edited reply.");
  await page.locator(".support-cluster-row", { hasText: "USD / account access" }).click();
  await page.locator(".support-cluster-row", { hasText: "KYC & verification" }).click();
  await page.locator(".support-case-row").first().click();
  await expect(editor).toHaveValue("My carefully edited reply.");
  await page.getByRole("searchbox", { name: "Search support conversations" }).fill("no-match-for-this-case");
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await page.locator(".support-case-row").first().click();
  await expect(editor).toHaveValue("My carefully edited reply.");
});

test("support metrics filter conversations and search recovers from an empty result", async ({ page }) => {
  await page.goto("/support");
  await page.getByRole("button", { name: /^Waiting on us / }).click();
  const rows = page.locator(".support-case-row");
  await expect(rows).toHaveCount(3);
  for (const row of await rows.all()) await expect(row).toContainText("Waiting on us");
  await page.getByRole("searchbox", { name: "Search support conversations" }).fill("no-such-customer");
  await expect(page.getByRole("heading", { name: "No matching conversations" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(rows).toHaveCount(10);
  await page.getByRole("searchbox", { name: "Search support conversations" }).fill("Customer B2");
  await expect(rows).toHaveCount(1);
  await rows.first().click();
  await expect(page.getByRole("button", { name: "Generate draft", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Escalate", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Back to cases" }).click();
  await expect(rows).toHaveCount(1);
});

test("support is readable on narrow screens in both themes", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/support");
  await expect(page.getByRole("heading", { name: "Support", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.locator(".support-case-row").first().click();
  await expect(page.getByRole("button", { name: "Generate draft", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("resizing an open mobile drawer releases document scrolling and resets navigation", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/support");
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator("body")).not.toHaveCSS("overflow", "hidden");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "Open navigation", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#workspace-sidebar")).toBeHidden();
});
