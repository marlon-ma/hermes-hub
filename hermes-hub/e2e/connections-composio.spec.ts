import { expect, test, type Locator, type Page } from "@playwright/test";

// Composio app directory on /connections (plan Task 8 Step 1).
//
// Requires a dev server with HERMES_COMPOSIO_ENABLED=true and an
// authenticated (or preview-mode) session at HERMES_E2E_BASE_URL. The
// Discover tab is fully functional without a live Composio key — the
// reviewed registry serves with degraded=true — so these tests exercise
// search, categories, the app drawer, badges, and keyboard navigation
// without any provider credentials. CI stays green until the pilot env
// exists via the gate below.
test.skip(process.env.HERMES_E2E_COMPOSIO !== "true", "needs composio-enabled dev server");

const DESKTOP = { height: 900, width: 1440 };
const MOBILE = { height: 844, width: 390 };

// The Discover tabpanel — row queries are scoped here so buttons elsewhere
// on the page (e.g. the Slack connection card) never collide in strict mode.
function discoverPanel(page: Page): Locator {
  return page.getByRole("tabpanel");
}

async function openDiscover(page: Page): Promise<Locator> {
  await page.goto("/connections");
  await page.getByRole("tab", { name: "Discover" }).click();
  const panel = discoverPanel(page);
  // Skeleton rows resolve into the reviewed registry; GitHub is the pilot
  // toolkit and must always be present.
  await expect(panel.getByRole("button", { name: /GitHub/ })).toBeVisible();
  return panel;
}

test.describe("desktop", () => {
  test.use({ viewport: DESKTOP });

  test("renders the workspace tabs and the privacy boundary", async ({ page }) => {
    await page.goto("/connections");
    await expect(page.getByRole("tablist", { name: "Connections view" })).toBeVisible();
    await expect(page.getByRole("tab", { name: /Connected/ })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Discover" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Automations" })).toBeVisible();
    await expect(page.getByText("Connections are isolated to your Personal Runtime")).toBeVisible();
    // The legacy trio must be gone behind the flag.
    await expect(page.getByText("Google Workspace")).toHaveCount(0);
  });

  test("search filters the reviewed registry without flashing empty", async ({ page }) => {
    const panel = await openDiscover(page);
    const search = panel.getByRole("searchbox", { name: "Search apps" });
    await search.fill("git");
    await expect(panel.getByRole("button", { name: /GitHub/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: /Notion/ })).toHaveCount(0);
    await search.fill("zzz-no-such-app");
    await expect(panel.getByText("No apps match your search.")).toBeVisible();
    await panel.getByRole("button", { name: "Clear search" }).click();
    await expect(panel.getByRole("button", { name: /Notion/ })).toBeVisible();
  });

  test("category chips narrow and toggle back off", async ({ page }) => {
    const panel = await openDiscover(page);
    // exact: toolkit rows carry the category text in their accessible name,
    // so a substring match collides with the GitHub/Linear rows.
    const engineering = panel.getByRole("button", { exact: true, name: "Engineering" });
    await engineering.click();
    await expect(engineering).toHaveAttribute("aria-pressed", "true");
    await expect(panel.getByRole("button", { name: /GitHub/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: /Gmail/ })).toHaveCount(0);
    // Clicking the active chip clears the filter.
    await engineering.click();
    await expect(panel.getByRole("button", { name: /Gmail/ })).toBeVisible();
  });

  test("opening an app shows capabilities and the add-account CTA", async ({ page }) => {
    const panel = await openDiscover(page);
    await panel.getByRole("button", { name: /GitHub/ }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText("What Saad can do")).toBeVisible();
    await expect(drawer.getByRole("button", { name: /Add account/ })).toBeVisible();
    await expect(drawer.getByText("Personal Runtime only")).toBeVisible();
  });

  test("coming_soon toolkits are visibly disabled states", async ({ page }) => {
    const panel = await openDiscover(page);
    const linearRow = panel.getByRole("button", { name: /Linear/ });
    await expect(linearRow.getByText("Coming soon")).toBeVisible();
    await linearRow.click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("button", { name: "Coming soon" })).toBeDisabled();
  });

  test("degraded catalog still lists the reviewed registry", async ({ page }) => {
    const panel = await openDiscover(page);
    // With no reachable Composio key the degraded note shows; with a live key
    // it does not. Either way the registry rows must render.
    await expect(panel.getByRole("button", { name: /GitHub/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: /Slack/ })).toBeVisible();
  });

  test("keyboard: tabs arrow-navigate, drawer opens on Enter, focus returns on close", async ({ page }) => {
    await openDiscover(page);
    // Arrow keys move between tabs (roving tabindex).
    await page.getByRole("tab", { name: "Discover" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name: "Automations" })).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByRole("tab", { name: "Discover" })).toBeFocused();

    const row = discoverPanel(page).getByRole("button", { name: /GitHub/ });
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Radix restores focus to the row that opened the drawer.
    await expect(row).toBeFocused();
  });

  test("long toolkit names truncate with a title attribute", async ({ page }) => {
    await openDiscover(page);
    const name = page.getByTitle("Google Calendar");
    await expect(name).toBeVisible();
    await expect(name).toHaveCSS("text-overflow", "ellipsis");
  });

  test("automations tab defaults off with an explainer", async ({ page }) => {
    await page.goto("/connections");
    await page.getByRole("tab", { name: "Automations" }).click();
    // Empty state (fresh user) or the trigger list — both are valid; the
    // empty state must carry the off-by-default copy. Against a preview env
    // with no Supabase the triggers API fails, and the tab must degrade to
    // its retryable error state rather than crash.
    const emptyState = page.getByText("Automations are off by default");
    const anySwitch = page.getByRole("switch").first();
    const degradedState = page.getByText("Automations could not be loaded");
    await expect(emptyState.or(anySwitch).or(degradedState).first()).toBeVisible();
  });
});

test.describe("mobile", () => {
  test.use({ viewport: MOBILE });

  test("no horizontal scroll and tabs stay reachable", async ({ page }) => {
    await openDiscover(page);
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(page.getByRole("tab", { name: /Connected/ })).toBeVisible();
  });

  test("the app drawer is a full-width sheet", async ({ page }) => {
    const panel = await openDiscover(page);
    await panel.getByRole("button", { name: /GitHub/ }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    const box = await drawer.boundingBox();
    expect(box).not.toBeNull();
    expect(Math.round(box!.width)).toBeGreaterThanOrEqual(MOBILE.width - 1);
    await expect(drawer.getByRole("button", { name: "Close app details" })).toBeVisible();
  });
});
