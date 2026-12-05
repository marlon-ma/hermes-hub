import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_APPROVALS !== "true", "Requires isolated local preview");
const id = "f351e782-7db8-431a-8b90-e62a164b1949";

for (const failure of ["late registration", "network interruption"] as const) {
  test(`approval recovers from ${failure} without reloading`, async ({ page, baseURL }) => {
    if (!baseURL || new URL(baseURL).hostname !== "127.0.0.1") throw new Error("Use a loopback fixture server");
    let reads = 0;
    await page.route("**/api/approvals?*", route => route.fulfill({ json: { approvals: [] } }));
    await page.route(`**/api/approvals/${id}`, route => {
      reads++;
      if (reads <= (failure === "late registration" ? 7 : 3)) {
        return route.fulfill({ status: failure === "late registration" ? 404 : 503, json: { error: "Request not ready" } });
      }
      return route.fulfill({ json: { approval: { id, proposal_ref: id, action: "gmail.send", status: "pending",
        created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 1_800_000).toISOString(),
        payload_summary: { toolkit: "gmail", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "test@example.test", subject: "Test", body: "Draft" } } } } });
    });
    await page.route("**/api/hermes/conversations/*", route => route.fulfill({ json: { workspaceMode: "personal", messages: [
      { id: "assistant-fixture", role: "assistant", content: "Review this draft.", uiParts: [{ id: `approval:${id}`, kind: "approval", reference: id, version: 1, phase: "ready", presentation: "inline" }] },
    ] } }));
    await page.goto("/home?workspace=personal");
    await page.clock.install();
    await page.locator(".conversation-item", { hasText: "Weekly ops report draft" }).click();
    await expect.poll(() => reads).toBeGreaterThan(0);
    for (let i = 0; i < 9; i++) {
      await page.clock.runFor(5_000);
      await page.waitForTimeout(50);
    }
    await expect(page.locator(`[data-approval-id="${id}"]`)).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit email", exact: true })).toBeVisible();
  });
}
