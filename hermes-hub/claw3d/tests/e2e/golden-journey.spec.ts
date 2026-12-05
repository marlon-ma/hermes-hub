import { expect, test } from "@playwright/test";

import {
  startStubTasksGateway,
  type StubTasksGateway,
} from "./helpers/stubTasksGateway";

// Must match CLAW3D_GATEWAY_URL in playwright.golden.config.ts — the dev
// server's gateway proxy dials this port when the office connects, and the
// same env value reaches the browser as the local gateway default, so the
// office auto-connects without any /api/studio stubbing.
const STUB_GATEWAY_PORT = 18795;

test.skip(
  process.env.CLAW3D_E2E_STUB_GATEWAY !== "1",
  "Requires the stub-gateway web server: pnpm exec playwright test --config playwright.golden.config.ts"
);

let stubGateway: StubTasksGateway;

test.beforeAll(async () => {
  stubGateway = await startStubTasksGateway(STUB_GATEWAY_PORT);
});

test.afterAll(async () => {
  await stubGateway?.close();
});

test.beforeEach(async ({ page }) => {
  // The onboarding wizard covers the office on a fresh browser profile.
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("claw3d:onboarding:completed", "true");
    } catch {
      // Storage may be unavailable; the wizard is then dismissed manually.
    }
  });
});

test("golden journey: open office, open kanban via the menu, create a card", async ({
  page,
}) => {
  await page.goto("/");

  // Office shell is up.
  await expect(
    page.getByRole("button", { name: "Open headquarters sidebar" })
  ).toBeVisible({ timeout: 30_000 });

  // Connect to the stub gateway. Auto-connect can fire on its own from the
  // env-provided local defaults, but is not reliable in the dev shell, so
  // fall back to the user path: Menu -> Settings -> Connect. The "tasks"
  // capability from the hello frame is what routes the kanban board through
  // tasks.* instead of the local store, so gate on the connected badge.
  const connectedBadge = page.getByTitle("Runtime: demo (connected)");
  const autoConnected = await connectedBadge
    .waitFor({ timeout: 8_000 })
    .then(() => true)
    .catch(() => false);
  if (!autoConnected) {
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await expect(page.getByText("Selected backend: demo")).toBeVisible({
      timeout: 20_000,
    });
    const connectButton = page.getByRole("button", { name: "Connect", exact: true });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (await connectedBadge.isVisible()) break;
      if (await connectButton.isEnabled()) await connectButton.click();
      await connectedBadge.waitFor({ timeout: 20_000 }).catch(() => {});
    }
    await expect(connectedBadge).toBeVisible();
    await page.getByRole("button", { name: "Close studio settings" }).click();
  }

  // Open the kanban board from the office menu.
  await page.getByRole("button", { name: "Menu" }).click();
  await page.getByRole("menuitem", { name: "Kanban board" }).click();

  // Immersive kanban board takeover is showing.
  await expect(
    page.getByText("Headquarters task routing, scheduling, and review.")
  ).toBeVisible({ timeout: 15_000 });

  // Create a card.
  await page.getByRole("button", { name: "New Task" }).click();

  // The created card renders on the board from the gateway record...
  await expect(
    page.getByRole("button", { name: /^New task — Todo/ })
  ).toBeVisible({ timeout: 15_000 });
  // ...selected into the details panel.
  await expect(page.getByLabel("Title")).toHaveValue("New task");

  // The gateway received tasks.create with the right payload.
  await expect
    .poll(() => stubGateway.callsFor("tasks.create").length)
    .toBeGreaterThan(0);
  const [createCall] = stubGateway.callsFor("tasks.create");
  expect(createCall.params).toMatchObject({ title: "New task" });
  expect(createCall.params.description).toBeUndefined();
  expect(createCall.params.assignedAgentId).toBeUndefined();
});
