import { expect, test } from "@playwright/test";
import { startStubTasksGateway, type StubTasksGateway } from "./helpers/stubTasksGateway";

test.skip(process.env.CLAW3D_E2E_OFFICE_UX_GATEWAY !== "1", "Requires playwright.office-ux.config.ts and its local gateway fixture.");

let gateway: StubTasksGateway;
test.beforeAll(async () => { gateway = await startStubTasksGateway(18802); });
test.afterAll(async () => { await gateway?.close(); });
test.use({ viewport: { width: 390, height: 844 } });
test("compact Office chat stays inside mobile viewport with HQ open", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("claw3d:onboarding:completed", "true"));
  await page.goto("/");
  const connected = page.getByTitle("Runtime: demo (connected)");
  if (!await connected.waitFor({ timeout: 10_000 }).then(() => true).catch(() => false)) {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(connected).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Close studio settings" }).click();
  }
  await page.getByRole("button", { name: "Open headquarters sidebar" }).click();
  await page.getByRole("button", { name: "CHAT", exact: true }).click();
  const dock = page.getByTestId("office-chat-dock");
  await expect(dock.getByRole("button", { name: /^Chat with / }).first()).toBeVisible();
  await dock.getByRole("button", { name: /^Chat with / }).first().click();
  const composer = dock.getByPlaceholder("type a message");
  await expect(composer).toBeVisible();
  await composer.fill("Keep this Office draft");
  await expect(dock.getByText("Files are not supported by this connection.")).toBeVisible();
  await expect(dock.getByRole("button", { name: "Attach files" })).toHaveCount(0);
  await expect(dock.getByRole("button", { name: /Open Hub chat/i })).toHaveCount(0);
  const box = await dock.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect((await composer.boundingBox())!.width).toBeGreaterThan(230);
  await expect(dock.getByRole("button", { name: "Collapse agent list" })).toBeHidden();
  await page.screenshot({ path: "/tmp/hermes-office-mobile.png" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(dock.getByRole("button", { name: "Collapse agent list" })).toBeVisible();
  await expect(composer).toHaveValue("Keep this Office draft");
  const desktopDock = await dock.boundingBox();
  const headquarters = await page.getByRole("complementary").boundingBox();
  expect(desktopDock!.x).toBeGreaterThanOrEqual(0);
  expect(desktopDock!.x + desktopDock!.width).toBeLessThanOrEqual(headquarters!.x);
  await page.screenshot({ path: "/tmp/hermes-office-desktop.png" });
});
