import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires an isolated local fixture server");

const pages = [
  ["company-chat", "/home"], ["personal-chat", "/home?workspace=personal"],
  ["memory", "/memory"], ["agents", "/agents"], ["office", "/office"],
  ["tasks", "/tasks"], ["routines", "/tasks?view=routines"], ["support", "/support"],
  ["system", "/system"], ["connections", "/connections"], ["browser", "/browser"],
  ["knowledge", "/knowledge"], ["settings", "/settings"], ["review", "/learning"],
  ["notifications", "/notifications"], ["activity", "/activity"],
  ["job-hunt", "/job-hunt"],
] as const;

for (const width of [1280, 390]) {
  for (const [name, path] of pages) {
    test(`${name} loads without overflow at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error" && /hydration|server rendered|didn.t match/i.test(message.text())) errors.push(message.text());
      });
      await page.goto(path);
      await expect(page.locator("#main-content")).toBeVisible();
      await expect(page.locator(".hub-loading")).toHaveCount(0);
      await expect(page.locator(".hub-error-panel")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: /404|couldn.t load this page/i })).toHaveCount(0);
      // Let fonts settle before measuring layout and collecting the visual record.
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      // Avoid screenshot's default caret-style mutation during streamed hydration.
      await page.screenshot({ path: testInfo.outputPath(`${name}-${width}.png`), fullPage: true, caret: "initial" });
      expect(errors).toEqual([]);
    });
  }
}
