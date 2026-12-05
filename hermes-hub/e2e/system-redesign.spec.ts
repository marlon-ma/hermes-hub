import { expect, test } from "@playwright/test";
test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires local fixture server");
test("System focuses on failing signals and runtime search remains usable", async ({ page }) => {
  await page.route("**/api/system/status", (route) => route.fulfill({ json: {
    generatedAt: new Date().toISOString(), worker: { ok: true, data: { newestSeenAt: new Date().toISOString(), rows: [{ name: "worker-main", status: "ready", lastSeenAt: new Date().toISOString() }] } },
    runtimes: { ok: true, data: { rows: [{ id: "personal", workspaceMode: "personal", status: "unhealthy", deploymentMode: "docker", generation: 2, lastSeenAt: new Date().toISOString() }, { id: "company", workspaceMode: "company", status: "ready", deploymentMode: "docker", generation: 3, lastSeenAt: new Date().toISOString() }] } },
    jobs: { ok: true, data: { total: 8, windowHours: 24, byStatus: [{ status: "completed", count: 8 }], failures: [] } },
    kanban: { ok: false, error: "Board sync not available" },
  } }));
  await page.goto("/system");
  await page.getByRole("button", { name: /Issues/ }).click();
  await expect(page.locator(".system-card").filter({ hasText: "worker-main" })).not.toBeVisible();
  await expect(page.getByText("Board sync not available", { exact: true })).toBeVisible();
  await page.getByRole("searchbox", { name: "Filter runtimes" }).fill("company");
  await expect(page.locator(".system-row").filter({ hasText: "company" })).toBeVisible();
  await expect(page.locator(".system-row").filter({ hasText: "personal" })).toHaveCount(0);
  await page.getByRole("button", { name: /All signals/ }).click();
  await expect(page.getByText("worker-main", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: "/tmp/hermes-system-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400); // Finish the shell's responsive transition before visual capture.
  await page.screenshot({ path: "/tmp/hermes-system-mobile.png", fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("failed refresh cannot claim that stale health signals are current", async ({ page }) => {
  let failing = false;
  await page.route("**/api/system/status", (route) => route.fulfill(failing ? { status: 502, json: { error: "Status connection lost" } } : { json: {
    generatedAt: new Date().toISOString(),
    worker: { ok: true, data: { newestSeenAt: null, rows: [] } },
    runtimes: { ok: true, data: { rows: [] } }, jobs: { ok: true, data: { total: 0, windowHours: 24, byStatus: [], failures: [] } },
    kanban: { ok: true, data: { count: 0, latestSyncedAt: null } },
  } }));
  await page.goto("/system");
  await page.getByRole("button", { name: /Issues/ }).click();
  await expect(page.getByText("No issues in the current signals")).toBeVisible();
  failing = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.locator(".system-board").getByRole("alert")).toContainText("Status connection lost");
  await expect(page.getByText("No issues in the current signals")).toHaveCount(0);
});
