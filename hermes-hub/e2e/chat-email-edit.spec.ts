import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_APPROVALS !== "true", "Requires isolated local preview");
const id = "f351e782-7db8-431a-8b90-e62a164b1949";
for (const width of [320, 390, 1280]) {
  test(`edited email is sent once and retains edits after failure at ${width}px`, async ({ page, baseURL }) => {
    if (!baseURL || new URL(baseURL).hostname !== "127.0.0.1") throw new Error("Use a loopback fixture server");
    await page.setViewportSize({ width, height: 900 });
    let status = "pending";
    let decisions = 0;
    let savedEdit: unknown = null;
    const commands: Record<string, unknown>[] = [];
    const approval = () => ({ id, proposal_ref: id, action: "gmail.thread.reply", status,
      created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 1_800_000).toISOString(),
      payload_summary: { toolkit: "gmail", tool: "GMAIL_REPLY_TO_THREAD", account_label: "My mailbox",
        arguments: { recipient_email: "debbie@example.test", subject: "Apartment 54E", message_body: "Hi Debbie,\nThank you for the update." } } });
    await page.route("**/api/**", route => route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 409, json: { error: "Unmocked fixture mutation" } }));
    await page.route("**/api/approvals?*", route => route.fulfill({ json: { approvals: [approval(), { ...approval(), id: "c01a049b-4679-468d-bcbe-e356b367d97d", proposal_ref: null }] } }));
    await page.route(`**/api/approvals/${id}`, async route => {
      if (route.request().method() === "PATCH") { decisions++; if (decisions === 1) { await route.fulfill({ status: 503, json: { error: "Temporary failure" } }); return; } savedEdit = route.request().postDataJSON().emailEdit; status = "approved"; await route.fulfill({ json: { ok: true, status } }); }
      else await route.fulfill({ json: { approval: approval() } });
    });
    await page.route("**/api/hermes/conversations/*", route => route.fulfill({ json: { workspaceMode: "personal", messages: [
      { id: "user-fixture", role: "user", content: "Please send the reply" },
      { id: "assistant-fixture", role: "assistant", content: "Review your reply below.", uiParts: [{ id: `approval:${id}`, kind: "approval", reference: id, version: 1, phase: "ready", presentation: "inline" }] },
    ] } }));
    await page.route("**/api/hermes/chat", async route => {
      commands.push(route.request().postDataJSON());
      await route.fulfill({ status: 409, json: { error: "Fixture stops before real execution" } });
    });
    await page.goto("/home?workspace=personal");
    if (width < 768) await page.getByRole("button", { name: "Open conversation history" }).click();
    await page.locator(".conversation-item", { hasText: "Weekly ops report draft" }).click();
    const card = page.locator(`[data-approval-id="${id}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText("Hi Debbie,");
    await expect(card).toContainText("debbie@example.test");
    await expect(page.getByText(/request from other activity/)).toHaveCount(0);
    await expect(card).not.toContainText("GMAIL_REPLY_TO_THREAD");
    const composer = page.getByRole("textbox", { name: "Ask Saad", exact: true });
    await composer.fill("Keep this unsent draft");
    await card.getByRole("button", { name: "Edit email", exact: true }).click();
    await card.getByLabel("To", { exact: true }).fill("updated@example.test");
    await card.getByLabel("Message", { exact: true }).fill("Edited by the user.\n谢谢!");
    await card.getByRole("button", { name: "Send reply", exact: true }).click();
    await expect(card.getByRole("alert")).toContainText("Temporary failure");
    await expect(card.getByLabel("Message", { exact: true })).toHaveValue("Edited by the user.\n谢谢!");
    await card.getByRole("button", { name: "Send reply", exact: true }).click();
    await expect.poll(() => commands.length).toBe(1);
    expect(decisions).toBe(2);
    expect(savedEdit).toEqual({ to: ["updated@example.test"], cc: [], bcc: [], subject: "Apartment 54E", body: "Edited by the user.\n谢谢!" });
    await expect(composer).toHaveValue("Keep this unsent draft");
    await expect(card).toContainText("Approved. Waiting for the execution result.");
    await card.getByRole("button", { name: "Continue in this chat" }).click();
    expect(commands.length).toBe(1);
    const bounds = await card.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: `/tmp/hermes-edited-approval-${width}.png`, fullPage: true });
  });
}
