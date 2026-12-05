import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires an isolated local fixture server");

test("opening an existing agent and New chat stay idle until the user sends", async ({ page }) => {
  const sent: Array<{ message: string; conversationId: string }> = [];
  let serverRefreshes = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/agents/my-2" && request.headers().rsc === "1") serverRefreshes += 1;
  });
  await page.route("**/api/hermes/chat", async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({
      contentType: "text/event-stream",
      body: 'event: assistant.completed\ndata: {"content":"I can help with that."}\n\n',
    });
  });
  await page.route("**/api/hermes/chat/*", (route) => route.fulfill({ json: { commandId: new URL(route.request().url()).pathname.split("/").at(-1), state: "succeeded", answer: "I can help with that." } }));
  await page.route("**/api/hermes/conversations?*", (route) => route.fulfill({ json: { conversations: [], workspaceMode: "personal" } }));
  await page.route("**/api/hermes/conversations/*", (route) => route.fulfill({ json: { messages: [], workspaceMode: "personal" } }));
  await page.goto("/agents");
  await page.locator('.agent-card-name a[href="/agents/my-2"]').click();
  const editor = page.getByRole("textbox", { name: "Ask Saad", exact: true });
  await expect(editor).toBeEnabled();
  await expect(page.locator("form.composer")).toBeVisible();
  // Recovery is async on mount. Wait until the composer accepts input before
  // checking that navigation did not send a hidden initial prompt.
  await editor.fill("Please explain what you can do");
  expect(sent).toHaveLength(0);
  const refreshesBeforeSend = serverRefreshes;
  await page.getByRole("button", { name: "New Chat", exact: true }).click();
  await expect(editor).toHaveValue("");
  await expect(editor).toBeEnabled();
  expect(sent).toHaveLength(0);
  await editor.fill("Please explain what you can do");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("I can help with that.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeHidden();
  expect(sent).toHaveLength(1);
  expect(sent[0].message).toBe("Please explain what you can do");
  expect(sent[0].conversationId).toMatch(/^agent-my-2-/);
  await expect.poll(() => serverRefreshes).toBeGreaterThan(refreshesBeforeSend);
  await page.getByRole("button", { name: "New Chat", exact: true }).click();
  await expect(editor).toHaveValue("");
  expect(sent).toHaveLength(1);
  await expect(page.getByText("I can help with that.", { exact: true })).toBeHidden();
});

test("agent description supports save, cancel, and a recoverable failure without starting chat", async ({ page }) => {
  const updates: unknown[] = [];
  let fail = false;
  let chatPosts = 0;
  await page.route("**/api/hermes/chat", (route) => { chatPosts += 1; return route.abort(); });
  await page.route("**/api/agents/my-2/description", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { status: updates.length ? "pending" : "synced", description: updates.length ? (updates.at(-1) as { description: string }).description : "Pulls the weekly numbers and drafts the Monday update.", description_hash: "fixture-hash", revision: updates.length, sources: [] } });
    const body = route.request().postDataJSON();
    updates.push(body);
    await route.fulfill({ status: fail ? 503 : 200, json: fail ? { error: "Description service unavailable" } : body });
  });
  await page.goto("/agents/my-2");
  await page.getByRole("button", { name: "Edit description", exact: true }).click();
  const description = page.getByRole("textbox", { name: "Description", exact: true });
  await description.fill("  Prepare the weekly operations report.  ");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Prepare the weekly operations report.", { exact: true })).toBeVisible();
  expect(updates).toEqual([{ description: "Prepare the weekly operations report." }]);
  await expect(page.getByText("Native description pending sync", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit description", exact: true }).click();
  await expect(description).toHaveValue("Prepare the weekly operations report.");
  await description.fill("A draft that will be cancelled");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByText("Prepare the weekly operations report.", { exact: true })).toBeVisible();
  expect(updates).toHaveLength(1);
  await page.getByRole("button", { name: "Edit description", exact: true }).click();
  await description.fill("Keep this draft after a failed save");
  fail = true;
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("region", { name: "About Weekly Report" }).getByRole("alert")).toContainText("Description service unavailable");
  await expect(description).toHaveValue("Keep this draft after a failed save");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  expect(chatPosts).toBe(0);
});

test("explicit new-agent setup still sends its create-agent invocation once", async ({ page }) => {
  const sent: Array<{ message: string }> = [];
  await page.route("**/api/hermes/chat", async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "text/event-stream", body: 'event: assistant.completed\ndata: {"content":"What should this new agent do?"}\n\n' });
  });
  await page.route("**/api/hermes/chat/*", (route) => route.fulfill({ json: { commandId: new URL(route.request().url()).pathname.split("/").at(-1), state: "succeeded", answer: "What should this new agent do?" } }));
  await page.route("**/api/agents/recent?*", (route) => route.fulfill({ json: { agents: [] } }));
  await page.goto("/agents/new?template=custom");
  await expect(page.getByText("What should this new agent do?", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeHidden();
  expect(sent).toHaveLength(1);
  expect(sent[0].message).toBe("/create-agent");
});

test("native confirmation renders the current Hub text after a chat edit", async ({ page }) => {
  await page.route("**/api/agents/my-2/description", route => route.fulfill({ json: { status: "synced", description: "Description changed in chat", description_hash: "fixture-hash", revision: 7, sources: [] } }));
  await page.goto("/agents/my-2");
  await expect(page.getByText("Description changed in chat", { exact: true })).toBeVisible();
  await expect(page.getByText("Native description confirmed", { exact: true })).toBeVisible();
  await expect(page.getByText("Pulls the weekly numbers and drafts the Monday update.", { exact: true })).toHaveCount(0);
});
