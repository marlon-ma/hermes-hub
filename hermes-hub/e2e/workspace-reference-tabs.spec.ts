import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires isolated local fixtures");

for (const width of [1280, 390]) {
  test(`agent pages retain one shared header and consistent primary navigation at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/hermes/conversations/*", (route) => route.fulfill({ json: { workspaceMode: "personal", messages: [] } }));
    await page.route("**/api/approvals?*", (route) => route.fulfill({ json: { approvals: [] } }));
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    for (const [tab, suffix] of [["Chat", ""], ["Tasks", "/tasks"], ["Results", "/results"], ["Messages", "/messages"], ["Notebooks", "/notebooks"], ["Memory", "/memory"], ["Share", "/share"]]) {
      await page.goto(`/agents/my-2${suffix}`);
      const header = page.locator('[data-workspace-header]').first();
      await expect(header, tab).toBeVisible();
      await expect(page.locator("main [data-workspace-header] h1"), tab).toHaveCount(1);
      if (tab === "Chat") {
        const heading = (await header.locator("h1").boundingBox())!;
        const container = (await header.boundingBox())!;
        expect(heading.x).toBeGreaterThanOrEqual(container.x - 1);
        expect(heading.x + heading.width).toBeLessThanOrEqual(container.x + container.width + 1);
        expect(heading.width).toBeGreaterThan(60);
      }
      await expect(header, tab).toHaveAttribute("data-workspace-header", tab === "Chat" ? "compact" : "standard");
      const nav = page.getByRole("navigation", { name: "Agent pages" });
      await expect(nav).toHaveClass(/workspace-tabs/);
      const selected = nav.getByRole("link", { name: tab, exact: true });
      await expect(selected).toHaveAttribute("aria-current", "page");
      await selected.scrollIntoViewIfNeeded();
      const style = await selected.evaluate((node) => ({ height: getComputedStyle(node, "::after").height, padding: getComputedStyle(node).paddingTop, background: getComputedStyle(node).backgroundColor }));
      // Segmented tabs (2026-09-06): no ::after underline; the selected segment is filled.
      expect(style.height, tab).toBe("auto");
      expect(style.background, tab).not.toBe("rgba(0, 0, 0, 0)");
      for (const link of await nav.getByRole("link").all()) expect(await link.getAttribute("href")).toMatch(/^\/agents\/my-2(?:\/(tasks|results|messages|notebooks|memory|share))?$/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), tab).toBeLessThanOrEqual(width);
      if (tab === "Notebooks") {
        const search = await page.getByRole("searchbox", { name: "Find a notebook" }).locator("..").boundingBox();
        expect(search!.height).toBeGreaterThanOrEqual(44);
        expect(search!.height).toBeLessThanOrEqual(48);
      }
      await page.screenshot({ path: testInfo.outputPath(`agent-${tab.toLowerCase()}-${width}.png`), fullPage: true });
    }
    for (const [name, route] of [["new-agent", "/agents/new"], ["agent-rooms", "/agents/rooms"]]) {
      await page.goto(route);
      await expect(page.locator('[data-workspace-header="standard"]')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`), fullPage: true });
    }
    expect(errors).toEqual([]);
  });
}

test("secondary filters use the shared active treatment without losing the selected view", async ({ page }) => {
  await page.goto("/agents");
  const review = page.getByRole("button", { name: /^To review / });
  await review.click();
  const expected = await page.evaluate(() => ({ ink: getComputedStyle(document.body).getPropertyValue("--ink").trim(), surface: getComputedStyle(document.body).getPropertyValue("--surface").trim() }));
  expect(expected.ink).toBeTruthy();
  const reviewStyle = await review.evaluate((node) => ({ background: getComputedStyle(node).backgroundColor, color: getComputedStyle(node).color }));
  await page.goto("/memory");
  await page.getByRole("tab", { name: "Memory library", exact: true }).click();
  const all = page.locator('[aria-label="Memory kind"]').getByRole("button", { name: /^All/ });
  await expect(all).toHaveAttribute("aria-pressed", "true");
  expect(await all.evaluate((node) => ({ background: getComputedStyle(node).backgroundColor, color: getComputedStyle(node).color }))).toEqual(reviewStyle);
});

test("My Saad setup and provisioning states retain the shared hierarchy on both sizes", async ({ page, context }, testInfo) => {
  test.setTimeout(90_000);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const variant of ["fresh", "provisioning", "failed"]) {
      await context.addCookies([{ name: "hermes_preview_variant", value: variant, url: process.env.HERMES_E2E_BASE_URL ?? "http://localhost:3000" }]);
      await page.goto("/my-saad");
      const header = page.locator('[data-workspace-header="standard"]');
      await expect(header).toBeVisible();
      await expect(header.locator("h1")).toHaveText(variant === "fresh" ? "Make Saad yours" : variant === "failed" ? "Needs attention" : "Getting your own space");
      expect(await page.evaluate(() => document.documentElement.scrollWidth), variant).toBeLessThanOrEqual(width);
      if (variant === "fresh") {
        await expect(page.getByRole("textbox", { name: "Agent name" })).toBeVisible();
        await page.getByRole("textbox", { name: "Agent name" }).fill("Local fixture only");
        await expect(page.getByRole("textbox", { name: "Agent name" })).toHaveValue("Local fixture only");
      }
      await page.screenshot({ path: testInfo.outputPath(`my-saad-${variant}-${width}.png`), fullPage: true });
    }
  }
});
