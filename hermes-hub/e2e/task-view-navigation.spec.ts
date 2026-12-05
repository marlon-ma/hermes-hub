import { expect, test, type Page } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires isolated local fixtures");

async function fixture(page: Page) {
  const runtime = { runtimeId: "00000000-0000-4000-8000-0000000000a1", workspaceMode: "personal", displayName: "My Saad", isDefault: true };
  await page.route("**/api/tasks/stream", (route) => route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" }));
  await page.route("**/api/tasks/suggestions", (route) => route.fulfill({ json: { suggestions: [] } }));
  await page.route("**/api/tasks/assignees", (route) => route.fulfill({ json: { assignees: [] } }));
  await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: {
    board: { available: true, tasks: [], totalCount: 0, syncedAt: new Date().toISOString() }, runtimes: [runtime],
  } }));
  await page.route("**/api/tasks/routines", (route) => route.fulfill({ json: {
    checkedAt: new Date().toISOString(), runtimes: [{ ...runtime, runtimeName: "My Saad", available: true, canToggle: true, error: null, routines: [] }],
  } }));
}

test("clicking Routines from Active updates visible content and browser history", async ({ page }) => {
  await fixture(page);
  await page.goto("/tasks?view=active&context=keep#work");
  const tabs = page.getByRole("navigation", { name: "Task view", exact: true });
  const active = tabs.getByRole("button", { name: /Active/ });
  const routines = tabs.getByRole("button", { name: "Routines", exact: true });
  const all = tabs.getByRole("button", { name: /All tasks/ });
  await expect(page.getByRole("heading", { name: "Nothing in progress" })).toBeVisible();
  await expect(active).toHaveAttribute("aria-pressed", "true");

  await routines.click();
  await expect(page).toHaveURL(/view=routines&context=keep#work$/);
  await expect(page.getByRole("heading", { name: "Routines", exact: true })).toBeVisible();
  await expect(routines).toHaveAttribute("aria-pressed", "true");
  await expect(active).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("heading", { name: "Scheduled routines", exact: true })).toBeVisible();

  await all.click();
  await expect(page).toHaveURL(/\/tasks\?context=keep#work$/);
  await expect(page.getByRole("heading", { name: "Tasks", exact: true })).toBeVisible();
  await expect(all).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Scheduled routines", exact: true })).toBeHidden();

  await page.goBack();
  await expect(routines).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Routines", exact: true })).toBeVisible();
  await page.goBack();
  await expect(active).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Nothing in progress" })).toBeVisible();
  await page.goForward();
  await expect(routines).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Scheduled routines", exact: true })).toBeVisible();
});

test("keyboard view changes retain the search and survive reload", async ({ page }) => {
  await fixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tasks?view=finished");
  const search = page.getByRole("searchbox", { name: "Search tasks", exact: true });
  await search.fill("retained search");
  const routines = page.getByRole("navigation", { name: "Task view", exact: true }).getByRole("button", { name: "Routines", exact: true });
  await routines.press("Enter");
  await expect(page.getByRole("heading", { name: "Routines", exact: true })).toBeVisible();
  await expect(search).toHaveValue("retained search");
  await expect(routines).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.reload();
  await expect(routines).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Routines", exact: true })).toBeVisible();
});
