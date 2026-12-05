import { expect, test, type Page } from "@playwright/test";
import type { KanbanTask, TaskRuntime } from "../lib/hermes/kanban-types";

test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires a preview server");
const runtimeId = "00000000-0000-4000-8000-0000000000a1";
const opId = "00000000-0000-4000-8000-0000000000b1";
const task = (id: string, status: KanbanTask["status"], extra: Partial<KanbanTask> = {}): KanbanTask => ({
  id, title: id, runtimeId, status, assignee: "saad", attachments: [], blockKind: null,
  blockReason: null, completedAt: null, createdAt: "2026-09-06T12:00:00Z", consecutiveFailures: 0,
  lastFailureError: null, lastHeartbeatAt: null, priority: 0, result: null, sessionId: null,
  startedAt: null, syncedAt: null, ...extra,
});

async function board(page: Page, tasks: KanbanTask[], runtimes: TaskRuntime[] = [{ runtimeId, displayName: "My Saad", workspaceMode: "personal", isDefault: true }]) {
  await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: {
    board: { available: true, tasks, totalCount: tasks.length, syncedAt: new Date().toISOString(), hasMore: false },
    runtimes,
  } }));
  await page.goto("/tasks");
  await expect(page.locator(".task-center")).toBeVisible();
}

test("only an explicit input request is highlighted; dependencies and failures stay visible", async ({ page }) => {
  await board(page, [
    task("Confirm scope", "blocked", { blockKind: "needs_input", blockReason: "Which scope?" }),
    task("Waiting for research", "blocked", { blockKind: "dependency" }),
    task("Retrying download", "ready", { consecutiveFailures: 2, lastFailureError: "503" }),
  ]);
  await expect(page.locator(".needs-rows")).toContainText("Confirm scope");
  await expect(page.locator(".needs-rows")).not.toContainText("Retrying download");
  await expect(page.locator(".inbox-card", { hasText: "Waiting for research" })).toBeVisible();
  await expect(page.locator(".inbox-card", { hasText: "Retrying download" })).toBeVisible();
});

test("deletion stays visible while queued and exposes a worker failure", async ({ page }) => {
  let status = "queued";
  await page.route("**/api/tasks/ops?*", (route) => route.fulfill({ json: { operations: [{ id: opId, status, error: status === "failed" ? "Runtime denied deletion" : null }] } }));
  await page.route(/\/api\/tasks\/Delete%20me(?:\?|$)/, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 202, json: { opId, status: "queued" } })
    : route.fulfill({ json: { detail: { runs: [], comments: [], events: [], logTail: null } } }));
  await board(page, [task("Delete me", "running")]);
  await page.locator(".inbox-card", { hasText: "Delete me" }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByRole("button", { name: "Stop and delete", exact: true }).click();
  await expect(drawer).toContainText("stopped");
  await drawer.getByRole("button", { name: "Confirm delete", exact: true }).click();
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("waiting for the runtime");
  status = "failed";
  await expect(page.locator(".task-toast")).toContainText("Runtime denied deletion", { timeout: 15000 });
  await expect(drawer.getByRole("button", { name: "Stop and delete", exact: true })).toBeEnabled();
});

test("confirmed deletion removes the task only after the worker reports done", async ({ page }) => {
  let status = "queued";
  await page.route("**/api/tasks/ops?*", (route) => route.fulfill({ json: { operations: [{ id: opId, status }] } }));
  await page.route("**/api/tasks/remove", (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 202, json: { opId, status: "queued" } }) : route.continue());
  await board(page, [task("remove", "done")]);
  await page.locator(".inbox-card", { hasText: "remove" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Confirm delete", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  status = "done";
  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15000 });
  await expect(page.locator(".task-toast")).toContainText("Deleted");
  await expect(page.locator(".inbox-card", { hasText: "remove" })).toHaveCount(0);
});

test("filtered empty state lets the user clear filters", async ({ page }) => {
  await board(page, [task("Research market", "todo")]);
  await page.getByRole("searchbox", { name: "Search tasks" }).fill("no-match");
  await expect(page.getByText("Nothing matches.", { exact: true })).toBeVisible();
  await expect(page.locator(".task-view-tab", { hasText: "All tasks" })).toContainText("0");
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(page.locator(".inbox-card", { hasText: "Research market" })).toBeVisible();
});

test("mobile task controls stay within the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await board(page, [task("Research market", "todo")]);
  await expect(page.locator(".inbox-card", { hasText: "Research market" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("workspace and agent filters narrow tasks and remain reachable on mobile", async ({ page }) => {
  const companyId = "00000000-0000-4000-8000-0000000000b2";
  await board(page, [
    task("Personal research", "running", { assignee: "researcher" }),
    task("Personal writing", "running", { assignee: "writer" }),
    task("Company research", "running", { assignee: "researcher", runtimeId: companyId }),
  ], [
    { runtimeId, displayName: "My Saad", workspaceMode: "personal", isDefault: true },
    { runtimeId: companyId, displayName: "Company", workspaceMode: "company", isDefault: false },
  ]);
  const workspace = page.getByRole("combobox", { name: "Filter by workspace", exact: true });
  const agent = page.getByRole("combobox", { name: "Filter tasks by agent", exact: true });
  await expect(page.locator(".inbox-card", { hasText: "Personal research" })).toBeVisible();
  await expect(page.locator(".inbox-card", { hasText: "Company research" })).toHaveCount(0);
  await agent.selectOption("agent:writer");
  await expect(page.locator(".inbox-card", { hasText: "Personal writing" })).toBeVisible();
  await expect(page.locator(".inbox-card")).toHaveCount(1);
  await workspace.selectOption(companyId);
  await expect(page.getByText("Nothing matches.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Clear filters", exact: true }).click();
  await expect(page.locator(".inbox-card")).toHaveCount(3);
  await workspace.selectOption(companyId);
  await expect(page.locator(".inbox-card", { hasText: "Company research" })).toBeVisible();
  await expect(page.locator(".inbox-card")).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(workspace).toBeVisible();
  await expect(agent).toBeVisible();
  for (const control of [workspace, agent, page.getByRole("button", { name: "Archived", exact: true })]) {
    const bounds = (await control.boundingBox())!;
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: "/tmp/hermes-tasks-unified-mobile.png", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await workspace.selectOption("");
  await page.screenshot({ path: "/tmp/hermes-tasks-unified-desktop.png", fullPage: true });
});

test("Routines history is not hidden by an agent filter retained for Tasks", async ({ page }) => {
  await page.route("**/api/tasks/routines", (route) => route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: [] } }));
  await board(page, [
    task("research-1", "done", { title: "Research digest", assignee: "researcher", result: "First research result", createdAt: "2026-09-06T09:00:00Z", completedAt: "2026-09-06T10:00:00Z" }),
    task("research-2", "done", { title: "Research digest", assignee: "researcher", result: "Latest research result", createdAt: "2026-09-07T09:00:00Z", completedAt: "2026-09-07T10:00:00Z" }),
    task("Writing brief", "running", { assignee: "writer" }),
  ]);
  await page.getByRole("combobox", { name: "Filter tasks by agent" }).selectOption("agent:writer");
  const tabs = page.getByRole("navigation", { name: "Task view", exact: true });
  await tabs.getByRole("button", { name: "Routines", exact: true }).click();
  await expect(page.getByRole("group", { name: "Choose an execution", exact: true }).getByRole("button")).toHaveCount(2);
  await expect(page.locator(".routine-result-preview")).toContainText("Latest research result");
  await tabs.getByRole("button", { name: /All tasks/ }).click();
  await expect(page.getByRole("combobox", { name: "Filter tasks by agent" })).toHaveValue("agent:writer");
  await expect(page.locator(".inbox-card")).toHaveCount(1);
  await expect(page.locator(".inbox-card")).toContainText("Writing brief");
});


test("task details expose a failed read and recover on retry", async ({ page }) => {
  let failing = true;
  await page.route(/\/api\/tasks\/detail\?/, (route) => route.fulfill(failing
    ? { status: 503, json: { error: "Detail temporarily unavailable" } }
    : { json: { detail: { body: "Recovered task brief", runs: [], comments: [], events: [], logTail: null } } }));
  await board(page, [task("detail", "todo")]);
  await page.locator(".inbox-card", { hasText: "detail" }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText("Detail temporarily unavailable");
  failing = false;
  await drawer.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(drawer).toContainText("Recovered task brief");
});

test("stored visit and section preferences hydrate cleanly on hard reload", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error" && /hydration|hydrated|server rendered/i.test(message.text())) errors.push(message.text()); });
  await page.addInitScript(() => {
    localStorage.setItem("hub.tasks.lastSeenAt", String(Date.now() + 60_000));
    localStorage.setItem("hub.tasks.section.finished", "0");
  });
  await page.setViewportSize({ width: 1082, height: 900 });
  await page.goto("/tasks");
  await page.reload();
  const finished = page.locator('[data-section="finished"]');
  await expect(finished.getByRole("button", { name: /Just finished/ })).toHaveAttribute("aria-expanded", "false");
  await expect(finished).toContainText("Results ready to read");
  expect(errors).toEqual([]);
  const create = page.locator(".task-center .page-header").getByRole("button", { name: "New task", exact: true });
  await expect(create).toHaveCSS("white-space", "nowrap");
  await expect(create).toHaveCSS("flex-shrink", "0");
});
