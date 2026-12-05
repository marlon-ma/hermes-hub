import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_MANAGE !== "true", "Requires the isolated preview server");

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", (route) => route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 409, json: { error: "Read-only presentation check" } }));
  await page.route("**/api/notifications/rules", (route) => route.fulfill({ json: { rules: [], slackConnected: false } }));
  await page.route("**/api/personal/composio/accounts", (route) => route.fulfill({ json: { accounts: ["gmail", "github", "slack"].map((toolkit, index) => ({ id: `preview-${index}`, toolkit, status: "active", label: "Work", providerHint: "Your connected account", createdAt: null, lastCheckedAt: null, revokedAt: null })) } }));
  await page.route("**/api/personal/composio/catalog?**", (route) => route.fulfill({ json: { toolkits: ["gmail", "github", "slack"].map((slug) => ({ slug, name: slug, category: "Work", reviewState: "available" })), totalMatching: 3 } }));
  await page.route("**/api/personal/composio/triggers**", (route) => route.fulfill({ json: { triggers: [], recipes: [] } }));
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`management pages and inner sections share the approved visual structure at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize(viewport);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const capture = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name).toBe(true);
      await page.screenshot({ path: `/tmp/hermes-manage-unified-${name}-${viewport.width}.png`, fullPage: true, caret: "initial" });
    };
    for (const route of ["connections", "browser", "knowledge", "knowledge/unavailable", "settings", "settings/access", "learning", "company-settings", "notifications", "activity", "computers"]) {
      await page.goto(`/${route}`);
      const header = page.locator('[data-workspace-header="standard"]');
      await expect(header).toHaveCount(1);
      await expect(header.locator("h1")).toBeVisible();
      await expect(header.locator("h1")).toHaveCSS("font-size", viewport.width === 1280 ? "38px" : "30px");
      await capture(route.replaceAll("/", "-"));
      const mainTabs = page.locator('.workspace-tabs[role="tablist"]');
      if (await mainTabs.count()) {
        await expect(mainTabs.first()).toHaveAttribute("aria-orientation", "horizontal");
        const tabs = mainTabs.first().getByRole("tab");
        for (let index = 0; index < await tabs.count(); index += 1) {
          await tabs.nth(index).click();
          await expect(tabs.nth(index)).toHaveAttribute("aria-selected", "true");
          expect((await tabs.nth(index).boundingBox())!.height).toBeGreaterThanOrEqual(48);
          await capture(`${route.replaceAll("/", "-")}-tab-${index}`);
        }
      }
      if (route === "connections") {
        await page.getByRole("tab", { name: "Apps", exact: true }).click();
        const views = page.getByRole("tablist", { name: "Connections view" });
        await expect(views).toHaveClass(/workspace-filters/);
        for (const name of ["Connected", "Discover", "Automations"]) {
          const tab = views.getByRole("tab", { name: new RegExp(`^${name}`) });
          await tab.click();
          await expect(tab).toHaveAttribute("aria-selected", "true");
          await capture(`connections-${name.toLowerCase()}`);
        }
      }
      if (route === "settings/access") {
        for (const name of ["Requests", "Active access", "History"]) {
          await page.getByRole("button", { name: new RegExp(`^${name}`) }).click();
          await capture(`access-${name.toLowerCase().replaceAll(" ", "-")}`);
        }
      }
      if (route === "browser") {
        await page.getByRole("button", { name: "Start a session", exact: true }).click();
        await expect(page.locator("#browser-setup")).toHaveAttribute("open", "");
        await capture("browser-setup");
      }
    }
    expect(errors).toEqual([]);
  });

  test(`management secondary filters and review drawers remain consistent at ${viewport.width}px`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize(viewport);
    const capture = async (name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name).toBe(true);
      await page.screenshot({ path: `/tmp/hermes-manage-unified-${name}-${viewport.width}.png`, fullPage: true, caret: "initial" });
    };
    await page.goto("/connections");
    await page.getByRole("tab", { name: "Discover", exact: true }).click();
    const categories = page.getByRole("group", { name: "App categories" });
    for (let index = 0; index < await categories.getByRole("button").count(); index += 1) {
      await categories.getByRole("button").nth(index).click();
      await capture(`connections-category-${index}`);
    }
    await page.locator(".connector-toolkit-row").first().click();
    const appDialog = page.getByRole("dialog");
    await expect(appDialog).toBeVisible();
    expect((await appDialog.getByRole("button", { name: "Close app details" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await capture("connections-app-details");
    await page.keyboard.press("Escape");
    await expect(appDialog).toHaveCount(0);

    await page.goto("/learning");
    const reviewFilters = page.locator('[aria-label="Submission status"]').getByRole("button");
    for (let index = 0; index < await reviewFilters.count(); index += 1) {
      await reviewFilters.nth(index).click();
      await expect(reviewFilters.nth(index)).toHaveAttribute("aria-pressed", "true");
      await capture(`learning-status-${index}`);
    }
    await reviewFilters.first().click();
    await page.getByRole("button", { name: "Review", exact: true }).first().click();
    const review = page.getByRole("dialog");
    const note = review.getByRole("textbox");
    await note.fill("Keep this unsent review note.");
    await capture("learning-review-dialog");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Review", exact: true }).first().click();
    await expect(note).toHaveValue("Keep this unsent review note.");
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: /^Publishing/ }).click();
    if (viewport.width === 390) {
      const retired = page.locator(".list-row").filter({ has: page.getByRole("button", { name: "Roll back to this", exact: true }) }).first();
      expect((await retired.locator(".list-main").boundingBox())!.width).toBeGreaterThanOrEqual(220);
    }
    await capture("learning-publishing-current");
    await page.getByRole("button", { name: "Compose release", exact: true }).click();
    const compose = page.getByRole("dialog");
    await expect(compose).toBeVisible();
    await compose.getByRole("textbox", { name: "Release title", exact: true }).fill("Unsent draft for layout review");
    await compose.getByRole("checkbox").first().check();
    await expect.poll(async () => (await compose.getByRole("combobox").first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await capture("learning-compose-dialog");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Compose release", exact: true }).click();
    await expect(compose.getByRole("textbox", { name: "Release title", exact: true })).toHaveValue("Unsent draft for layout review");
    await expect(compose.getByRole("checkbox").first()).toBeChecked();
    await page.keyboard.press("Escape");

    await page.goto("/browser");
    const sessionFilters = page.locator('[aria-label="Browser session filters"]').getByRole("button");
    for (let index = 0; index < await sessionFilters.count(); index += 1) {
      await sessionFilters.nth(index).click();
      await expect(sessionFilters.nth(index)).toHaveAttribute("aria-pressed", "true");
      await capture(`browser-status-${index}`);
    }
    for (const unread of [false, true]) {
      await page.goto(`/notifications${unread ? "?read=unread" : ""}`);
      const filters = page.getByRole("navigation", { name: "Filter notifications" }).getByRole("link");
      for (let index = 0; index < await filters.count(); index += 1) {
        await filters.nth(index).click();
        await expect(filters.nth(index)).toHaveAttribute("aria-current", "page");
        await capture(`notifications-${unread ? "unread" : "all"}-kind-${index}`);
      }
    }
    await page.goto("/activity");
    const history = page.getByRole("navigation", { name: "Filter history" }).getByRole("link");
    for (let index = 0; index < await history.count(); index += 1) {
      await history.nth(index).click();
      await expect(history.nth(index)).toHaveAttribute("aria-current", "page");
      await capture(`history-kind-${index}`);
    }
  });
}
