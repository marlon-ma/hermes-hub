import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires an isolated local fixture server");

test("Support keeps filters compact and restores keyboard focus after reading a case", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/support");
  const filter = page.getByRole("button", { name: /^All conversations / });
  const search = page.getByRole("searchbox", { name: "Search support conversations" });
  expect(Math.abs((await filter.boundingBox())!.y - (await search.boundingBox())!.y)).toBeLessThan(4);
  expect((await filter.boundingBox())!.height).toBeLessThanOrEqual(44);
  const first = page.locator(".support-console .support-case-row").first();
  expect((await first.boundingBox())!.y).toBeLessThan(440);
  await page.screenshot({ path: "/tmp/hermes-support-consistency-desktop.png", fullPage: true });
  const title = await first.locator("strong").textContent();
  await first.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: title!, exact: true })).toBeFocused();
  await page.screenshot({ path: "/tmp/hermes-support-consistency-case-desktop.png", fullPage: true });
  await page.getByRole("button", { name: "Back to cases", exact: true }).click();
  await expect(first).toBeFocused();
  await search.fill("verification");
  await expect(page.getByRole("button", { name: "Clear filters", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(search).toHaveValue("");
});

test("mobile topics keep the conversation list reachable and retain filters", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/support");
  const topics = page.getByRole("combobox", { name: "Topic", exact: true });
  await expect(topics).toBeVisible();
  await expect(page.getByRole("complementary", { name: "Issue clusters" })).toBeHidden();
  expect((await page.locator(".support-console .support-case-row").first().boundingBox())!.y).toBeLessThan(610);
  await page.screenshot({ path: "/tmp/hermes-support-consistency-mobile.png", fullPage: true });
  await topics.selectOption("accounts");
  await expect(topics.locator("option:checked")).toHaveText("USD / account access (10)");
  await page.getByRole("button", { name: /^Waiting on us / }).click();
  await expect(topics).toHaveValue("accounts");
  await page.locator(".support-console .support-case-row").first().click();
  await page.screenshot({ path: "/tmp/hermes-support-consistency-case-mobile.png", fullPage: true });
  await page.getByRole("button", { name: "Back to cases", exact: true }).click();
  await expect(page.getByRole("button", { name: /^Waiting on us / })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  for (const control of [topics, page.getByRole("button", { name: "Refresh", exact: true })]) {
    expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
});

test("topic analysis is optional and opening it never starts a request", async ({ page }) => {
  let requests = 0;
  await page.route("**/api/support/analyze", async (route) => {
    requests += 1;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Fixture unavailable" }) });
  });
  await page.goto("/support");
  const run = page.getByRole("button", { name: "Run analysis", exact: true });
  await expect(run).toBeHidden();
  await page.getByText("Topic analysis", { exact: true }).click();
  await expect(run).toBeVisible();
  expect(requests).toBe(0);
  await run.click();
  await expect(page.locator(".support-console").getByRole("alert")).toContainText("Fixture unavailable");
  expect(requests).toBe(1);
});
