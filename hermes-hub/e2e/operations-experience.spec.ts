import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires a preview server");

test("System health stops loading on failure and offers a retry", async ({ page }) => {
  let failing = true;
  await page.route("**/api/system/status", (route) => route.fulfill(failing ? { status: 503, json: { error: "Status service disconnected" } } : { json: {
    generatedAt: new Date().toISOString(), worker: { ok: true, data: { rows: [], newestSeenAt: null } },
    runtimes: { ok: true, data: { rows: [] } }, jobs: { ok: true, data: { total: 0, windowHours: 24, byStatus: [], failures: [] } },
    kanban: { ok: true, data: { count: 0, latestSyncedAt: null } },
  } }));
  await page.goto("/system");
  await expect(page.locator(".system-board").getByRole("alert")).toContainText("Status service disconnected");
  await expect(page.getByText("Loading heartbeat…", { exact: true })).toHaveCount(0);
  failing = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("No runtime workers have registered", { exact: false })).toBeVisible();
  await expect(page.getByText("Loading delivery history…", { exact: true })).toHaveCount(0);
});

test("Job Hunt surfaces a failed watchlist removal and retains the board", async ({ page }) => {
  await page.route("**/api/personal/job-hunt/sources/src-1", (route) => route.fulfill({ status: 503, json: { error: "Watchlist unavailable" } }));
  await page.goto("/job-hunt");
  await page.getByRole("tab", { name: "Setup", exact: true }).click();
  const source = page.locator(".job-hunt-sources li", { hasText: "Northwind" });
  await source.getByRole("button", { name: /Remove/ }).click();
  await expect(page.locator(".job-hunt").getByRole("alert")).toContainText("Watchlist unavailable");
  await expect(source).toBeVisible();
});

test("Job Hunt tabs support keyboard navigation and matching panels", async ({ page }) => {
  await page.goto("/job-hunt");
  await page.getByRole("tab", { name: "Pipeline", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Setup", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "Setup", exact: true })).toBeVisible();
});

test("Job Hunt keeps the mobile pipeline near its controls without a decorative header row", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/job-hunt");
  await expect(page.getByRole("tab", { name: "Pipeline", exact: true })).toBeVisible();
  await expect(page.locator(".job-hunt-page .settings-hero-icon")).not.toBeVisible();
  expect((await page.locator(".job-hunt-board").boundingBox())!.y).toBeLessThan(400);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.screenshot({ path: "/tmp/hermes-job-hunt-mobile-final.png", fullPage: true, animations: "disabled" });
  await page.getByRole("tab", { name: "Setup", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save setup", exact: true })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
