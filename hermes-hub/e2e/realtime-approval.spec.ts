import { expect, test } from "@playwright/test";

test.skip(process.env.HERMES_E2E_APPROVALS !== "true", "Requires isolated local preview");
const id = "f351e782-7db8-431a-8b90-e62a164b1949";

test("live approval appears while timers are paused and the model stream is still open", async ({ page, baseURL }) => {
  if (!baseURL || new URL(baseURL).hostname !== "127.0.0.1") throw new Error("Use a loopback fixture server");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await page.addInitScript(() => {
    const nativeFetch = window.fetch;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    Object.assign(window, { emitApproval(reference: string) {
      controller.enqueue(new TextEncoder().encode(`event: tool.completed\ndata: ${JSON.stringify({
        tool_call_id: "approval-call", tool_name: "mcp__apps__execute",
        result: { status: "approval_required", proposal_id: reference },
      })}\n\n`));
    } });
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.origin);
      if (url.pathname === "/api/hermes/chat" && init?.method === "POST") {
        return new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c; } }), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (url.pathname.startsWith("/api/hermes/chat/") && (!init?.method || init.method === "GET")) {
        return Response.json({ commandId: url.pathname.split("/").at(-1), state: "running" });
      }
      return nativeFetch(input, init);
    };
  });
  await page.route("**/api/**", route => route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 409, json: { error: "Unmocked fixture mutation" } }));
  await page.route("**/api/approvals?*", route => route.fulfill({ json: { approvals: [] } }));
  await page.route(`**/api/approvals/${id}`, route => route.fulfill({ json: { approval: {
    id, proposal_ref: id, action: "gmail.send", status: "pending", created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 1_800_000).toISOString(),
    payload_summary: { toolkit: "gmail", tool: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "test@example.test", subject: "Draft", body: "Ready for review" } },
  } } }));
  await page.route("**/api/hermes/conversations/*", route => route.fulfill({ json: { messages: [], workspaceMode: "personal" } }));
  await page.goto("/home?workspace=personal");
  await page.getByRole("button", { name: "Open conversation history" }).click();
  await page.locator(".conversation-item", { hasText: "Weekly ops report draft" }).click();
  await page.getByRole("textbox", { name: "Ask Saad", exact: true }).fill("Prepare an email for my review");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeVisible();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await page.evaluate(reference => (window as unknown as { emitApproval(ref: string): void }).emitApproval(reference), id);
  const card = page.locator(`[data-approval-id="${id}"]`);
  await expect(card).toContainText("Ready for review");
  await expect(card.getByRole("button", { name: "Edit email", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Request stop", exact: true })).toBeVisible();
});
