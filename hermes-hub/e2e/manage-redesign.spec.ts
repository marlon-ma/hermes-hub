import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_MANAGE !== "true", "Requires the isolated preview server");

test.beforeEach(async ({ page }) => {
  // This suite never changes a connected account, live session, or real grant.
  await page.route("**/api/**", async (route) => {
    if (route.request().method() !== "GET") return route.fulfill({ status: 409, json: { error: "Read-only UI test" } });
    return route.continue();
  });
  await page.route("**/api/notifications/rules", (route) => route.fulfill({ json: { rules: [], slackConnected: false } }));
});

test("Settings restores deep links and default URLs, preserves history metadata and unsaved drafts", async ({ page }) => {
  await page.goto("/settings?section=privacy");
  await expect(page.getByRole("tab", { name: "Privacy & data" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Your agent" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Still my draft");
  await page.evaluate(() => history.replaceState({ ...history.state, manageTestMarker: "preserved" }, ""));
  await page.getByRole("tab", { name: "Notifications", exact: true }).click();
  expect(await page.evaluate(() => history.state.manageTestMarker)).toBe("preserved");
  await page.getByRole("tab", { name: "Your agent" }).click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Still my draft");
  await page.getByRole("tab", { name: "Account", exact: true }).click();
  await page.evaluate(() => { history.pushState(history.state, "", "/settings"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await expect(page.getByRole("tab", { name: "Your agent" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Still my draft");
  await expect(page.getByRole("tablist", { name: "Settings sections" })).toHaveAttribute("aria-orientation", "horizontal");
  await page.getByRole("tab", { name: "Your agent" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Notifications", exact: true })).toBeFocused();
});

test("Mobile Settings uses horizontal keyboard navigation and fits the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/settings");
  await expect(page.getByRole("tablist", { name: "Settings sections" })).toHaveAttribute("aria-orientation", "horizontal");
  await page.getByRole("tab", { name: "Your agent" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Notifications", exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("Review queues filter submissions without opening or accepting an approval", async ({ page }) => {
  await page.goto("/learning");
  await expect(page.getByRole("heading", { name: "Review inbox", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /^All submissions/ }).click();
  await page.getByRole("searchbox", { name: "Search knowledge submissions" }).fill("nothing-will-match-3921");
  await expect(page.getByRole("heading", { name: "No matching submissions" })).toBeVisible();
  await page.getByRole("button", { name: "View all submissions", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search knowledge submissions" })).toHaveValue("");
  await page.getByRole("tab", { name: /^Publishing/ }).click();
  await expect(page.getByRole("heading", { name: "From approved to available" })).toBeVisible();
});

test("Browser search has recovery and manual setup stays reachable without starting a run", async ({ page }) => {
  await page.goto("/browser");
  await page.getByRole("searchbox", { name: "Search browser sessions" }).fill("nothing-will-match-3921");
  await expect(page.getByRole("heading", { name: "No matching sessions" })).toBeVisible();
  await page.getByRole("button", { name: "Show all sessions", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search browser sessions" })).toHaveValue("");
  await page.getByRole("button", { name: "Start a session", exact: true }).click();
  await expect(page.locator("#browser-setup")).toHaveAttribute("open", "");
  await expect(page.getByRole("heading", { name: "Create a browser session" })).toBeVisible();
});

test("Browser takeover resumes the same session without marking the identity authenticated", async ({ page, baseURL }) => {
  if (!baseURL || !["127.0.0.1", "localhost"].includes(new URL(baseURL).hostname)) throw new Error("Browser control fixtures require a loopback server");
  const sessionId = "33333333-3333-4333-8333-333333333333";
  const controls: Array<{ sessionId: string; action: string }> = [];
  let status = "running";
  await page.route("**/api/browser/sessions", (route) => route.fulfill({ json: {
    available: true,
    agents: [],
    profiles: [{ id: "signin-profile", displayName: "Synthetic identity", trustDomain: "fixture.example", provider: "steel", status: "needs_auth" }],
    sessions: [{ id: sessionId, installationId: "my-2", profileId: "signin-profile", agentName: "Weekly Report",
      domain: "fixture.example", action: "Synthetic sign-in session", status, executionMode: "persistent_profile",
      provider: "steel", liveViewReference: null, createdAt: new Date().toISOString(), errorMessage: null, actions: [] }],
  } }));
  await page.route(`**/api/browser/sessions/${sessionId}`, async (route) => {
    expect(route.request().method()).toBe("PATCH");
    const { action } = route.request().postDataJSON() as { action: string };
    expect(["takeover", "resume"]).toContain(action);
    controls.push({ sessionId: new URL(route.request().url()).pathname.split("/").at(-1)!, action });
    status = action === "resume" ? "running" : "takeover";
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto("/browser");
  await page.getByRole("button", { name: "Start a session", exact: true }).click();
  await expect(page.locator("#browser-setup")).toHaveAttribute("open", "");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const session = page.locator(".browser-session").filter({ hasText: "Synthetic sign-in session" });
  await expect(session).toHaveAttribute("data-status", "running");
  await session.getByRole("button", { name: "Take over", exact: true }).click();
  await expect(session).toHaveAttribute("data-status", "takeover");
  await expect(page.getByRole("button", { name: "I finished signing in", exact: true })).toBeVisible();
  await session.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(session).toHaveAttribute("data-status", "running");
  expect(controls).toEqual([{ sessionId, action: "takeover" }, { sessionId, action: "resume" }]);
  await expect(page.getByText("fixture.example · Sign-in needed", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/browser$/);
});

test("Notifications unread view and Activity search give focused results", async ({ page }) => {
  await page.goto("/notifications?read=unread");
  await expect(page.getByRole("link", { name: "Unread", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".notification-row[data-read=true]")).toHaveCount(0);
  await page.goto("/activity");
  await page.getByRole("searchbox", { name: "Search recent activity" }).fill("nothing-will-match-3921");
  await expect(page.getByRole("heading", { name: "No matching activity" })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByRole("searchbox", { name: "Search recent activity" })).toHaveValue("");
});

test("Company settings separates controls and retains unsubmitted model choices", async ({ page }) => {
  await page.goto("/company-settings");
  await page.getByRole("button", { name: /Luna.*lighter general model/ }).click();
  await page.getByRole("tab", { name: "People & access", exact: true }).click();
  await expect(page.getByRole("tab", { name: "People & access", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Model & behavior", exact: true }).click();
  await expect(page.getByRole("button", { name: /Luna.*lighter general model/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Changes are ready to apply", { exact: true })).toBeVisible();
});

test("Management pages retain usable desktop and mobile layouts", async ({ page }) => {
  const renderErrors: string[] = [];
  page.on("pageerror", (error) => renderErrors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error" && /hydrat|Each child|cannot be a descendant/i.test(message.text())) renderErrors.push(message.text()); });
  await page.route("**/api/personal/composio/accounts", (route) => route.fulfill({ json: { accounts: ["gmail", "github", "slack"].map((toolkit, index) => ({ id: `preview-${index}`, toolkit, status: "active", label: "Work", providerHint: "Your connected account", createdAt: null, lastCheckedAt: null, revokedAt: null })) } }));
  await page.route("**/api/personal/composio/catalog?**", (route) => route.fulfill({ json: { toolkits: ["gmail", "github", "slack"].map((slug) => ({ slug, name: slug, category: "Work", reviewState: "available" })), totalMatching: 3 } }));
  for (const path of ["connections", "settings", "learning", "knowledge", "notifications", "activity", "settings/access", "company-settings"]) {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/${path}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    if (path === "connections") {
      await expect(page.locator(".connector-account-row:not(.connector-account-row-shimmer)")).toHaveCount(3);
      expect(await page.locator(".connector-group").first().evaluate((group) => group.getBoundingClientRect().top)).toBeLessThan(460);
    }
    // Keep caret styles untouched: Playwright's default inline caret mutation
    // can race streamed component hydration and create a test-only mismatch.
    await page.screenshot({ path: `/tmp/hermes-manage-${path.replaceAll("/", "-")}-desktop.png`, fullPage: true, caret: "initial" });
    await page.setViewportSize({ width: 390, height: 844 });
    // Capture the settled page, not the sidebar's resize transition.
    await expect(page.locator("#workspace-sidebar")).toHaveAttribute("data-open", "false");
    await expect.poll(() => page.locator("#workspace-sidebar").evaluate((sidebar) => sidebar.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), path).toBe(true);
    await page.screenshot({ path: `/tmp/hermes-manage-${path.replaceAll("/", "-")}-mobile.png`, fullPage: true, caret: "initial" });
    expect(renderErrors, `Client render errors on ${path}`).toEqual([]);
  }
});
