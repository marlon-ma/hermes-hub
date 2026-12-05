import { expect, test, type Page } from "@playwright/test";
test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires isolated local fixtures");
const runtimeId = "00000000-0000-4000-8000-0000000000a1";
const schedule = { id: "fintech", name: "Fintech Pulse", scheduleKind: "cron", scheduleDisplay: "0 9 * * *", enabled: true, nextRunAt: "2026-09-09T09:00:00Z", lastRunAt: "2026-09-08T09:00:00Z", lastRunOk: true, deliveryTarget: "slack" };
async function pickTaskHistory(page: Page) {
  const chooser = page.getByLabel("Choose a workflow");
  await expect(chooser).toBeVisible();
  const first = await chooser.locator('option[value^="task:"]').first().getAttribute("value");
  await chooser.selectOption(first!);
}
async function setup(page: Page, interrupted = false) {
  await page.route("**/api/tasks/routines/history?**", (route) => route.fulfill({ json: { routineId: new URL(route.request().url()).searchParams.get("routineId"), runs: [], selectedRun: null, limit: 20 } }));
  await page.route("**/api/tasks/stream", (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: ": fixture\n\n" }));
  await page.route("**/api/tasks/suggestions", (route) => route.fulfill({ json: { suggestions: [] } }));
  const tasks = Array.from({ length: 19 }, (_, index) => ({ id: `digest-${index}`, title: "Produce today's fintech digest", assignee: "fintech-pulse", status: "done", runtimeId, attachments: [], blockKind: null, blockReason: null, completedAt: new Date(Date.UTC(2026, 8, 7 - index, 10)).toISOString(), createdAt: new Date(Date.UTC(2026, 8, 7 - index, 9)).toISOString(), consecutiveFailures: 0, lastFailureError: null, lastHeartbeatAt: null, priority: 0, result: `# Digest ${index + 1}\n\nResearch from run ${index + 1}.`, sessionId: null, startedAt: null, syncedAt: null }));
  if (interrupted) tasks[1].status = "blocked";
  await page.route(/\/api\/tasks\?/, (route) => route.fulfill({ json: { board: { available: true, tasks, totalCount: 19, syncedAt: new Date().toISOString() }, runtimes: [{ runtimeId, workspaceMode: "personal", displayName: "My Saad", isDefault: true }] } }));
  await page.route("**/api/tasks/routines", (route) => route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeName: "My Saad", available: true, canToggle: true, error: null, routines: [schedule] }] } }));
}

async function descriptionFixture(page: Page, options: { canEdit?: boolean; failFirst?: boolean } = {}) {
  await setup(page);
  let description = "A daily briefing for the team.";
  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/tasks/routines", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      writes.push(body);
      if (options.failFirst && writes.length === 1) return route.fulfill({ status: 502, json: { error: "Description could not be saved." } });
      description = body.description;
      return route.fulfill({ json: { routine: { ...schedule, description } } });
    }
    return route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeName: "My Saad", available: true, canToggle: true, canRun: false, canRemove: false, canEditDescription: options.canEdit !== false, error: null, routines: [{ ...schedule, description }] }] } });
  });
  await page.goto("/tasks?view=routines");
  const card = page.locator(".scheduled-routine").filter({ hasText: "Fintech Pulse" });
  await card.getByText("Details", { exact: false }).click();
  return { card, writes };
}

test("routine description can be edited, survives refresh, and clears without a scheduler change", async ({ page }) => {
  const { card, writes } = await descriptionFixture(page);
  await card.getByRole("button", { name: "Edit description", exact: true }).click();
  const field = card.getByRole("textbox", { name: "Description", exact: true });
  await expect(field).toBeFocused();
  await field.fill("Tracks product announcements and funding news.");
  await card.getByRole("button", { name: "Save description", exact: true }).click();
  await expect(field).toHaveCount(0);
  await expect(card).toContainText("Tracks product announcements and funding news.");
  expect(writes).toEqual([{ runtimeId, routineId: schedule.id, description: "Tracks product announcements and funding news." }]);
  await page.reload();
  await expect(card).toContainText("Tracks product announcements and funding news.");
  await card.getByText("Details", { exact: false }).click();
  await card.getByRole("button", { name: "Edit description", exact: true }).click();
  await field.fill("");
  await card.getByRole("button", { name: "Save description", exact: true }).click();
  await expect(card).toContainText("No description yet.");
  expect(writes[1]).toEqual({ runtimeId, routineId: schedule.id, description: "" });
  await expect(card.locator(".routine-state")).toHaveText("Enabled");
});

test("routine description failures preserve the draft and cancel makes no write", async ({ page }) => {
  const { card, writes } = await descriptionFixture(page, { failFirst: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await card.getByRole("button", { name: "Edit description", exact: true }).click();
  const field = card.getByRole("textbox", { name: "Description", exact: true });
  await field.fill("My unsaved explanation.");
  await card.getByRole("button", { name: "Save description", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText("Description could not be saved.");
  await expect(field).toHaveValue("My unsaved explanation.");
  await expect(card.getByRole("button", { name: "Save description", exact: true })).toBeEnabled();
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(writes).toHaveLength(1);
  await card.getByRole("button", { name: "Edit description", exact: true }).click();
  await expect(field).toHaveValue("A daily briefing for the team.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: "/tmp/hermes-routine-description-mobile.png", fullPage: true });
});

test("routine description editing requires its explicit capability", async ({ page }) => {
  const { card } = await descriptionFixture(page, { canEdit: false });
  await expect(card).toContainText("A daily briefing for the team.");
  await expect(card.getByRole("button", { name: "Edit description", exact: true })).toHaveCount(0);
});

test("Routines has a shareable URL and selectable execution history separate from real schedules", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await setup(page);
  await page.goto("/tasks?view=routines&context=keep");
  await pickTaskHistory(page);
  await expect(page.getByRole("heading", { name: "Routines", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Scheduled routines", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Run history", exact: true })).toBeVisible();
  await expect(page.getByText("19 runs", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: /View run 2 / }).click();
  await expect(page.locator(".routine-result-preview")).toContainText("Research from run 2.");
  await page.getByRole("button", { name: /All tasks/ }).click();
  await expect(page).toHaveURL(/context=keep/);
  await page.goBack();
  await pickTaskHistory(page);
  await expect(page.getByRole("heading", { name: "Routines", exact: true })).toBeVisible();
  await page.getByLabel("Filter execution history").selectOption("failed");
  await expect(page.locator(".routine-result-preview")).toContainText("No runs have this outcome");
  await expect(page.locator(".routine-result-preview")).not.toContainText("Completed");
  await page.getByRole("button", { name: "Show all outcomes", exact: true }).click();
  await expect(page.getByRole("button", { name: /View run 2 / })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1100 });
  expect((await page.locator(".scheduled-routine").boundingBox())!.height).toBeLessThan(145);
  expect((await page.locator(".routine-result-preview").boundingBox())!.y).toBeLessThan(900);
  await page.screenshot({ path: "/tmp/hermes-routines-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400); // Let the desktop sidebar finish its responsive transition.
  await page.screenshot({ path: "/tmp/hermes-routines-mobile.png", fullPage: true });
  expect(errors).toEqual([]);
});

test("history results follow the selected outcome", async ({ page }) => {
  await setup(page, true);
  await page.goto("/tasks?view=routines");
  await pickTaskHistory(page);
  await page.getByLabel("Filter execution history").selectOption("failed");
  await expect(page.locator(".routine-result-preview")).toContainText("Research from run 2.");
  await expect(page.locator(".routine-result-preview .routine-state")).toHaveText("Interrupted");
  await page.getByLabel("Filter execution history").selectOption("ok");
  await expect(page.locator(".routine-result-preview")).toContainText("Research from run 1.");
  await expect(page.locator(".routine-result-preview .routine-state")).toHaveText("Completed");
});

test("an older catalog response cannot overwrite a confirmed schedule change", async ({ page }) => {
  await setup(page);
  await page.goto("/tasks?view=routines");
  await pickTaskHistory(page);
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  let release!: () => void;
  const pendingRead = new Promise<void>((resolve) => { release = resolve; });
  let reading = false;
  await page.route("**/api/tasks/routines", async (route) => {
    if (route.request().method() === "PATCH") return route.fulfill({ json: { routine: { ...schedule, enabled: false } } });
    reading = true;
    await pendingRead;
    return route.fallback();
  });
  await page.getByRole("button", { name: "Refresh schedules", exact: true }).click();
  await expect.poll(() => reading).toBe(true);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  release();
  await expect(page.locator(".scheduled-routine .routine-state")).toHaveText("Paused");
});

test("schedule pause stays enabled until confirmed, and failure keeps controls available", async ({ page }) => {
  await setup(page);
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/tasks/routines", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    await wait;
    await route.fulfill({ status: 502, json: { error: "Scheduler disconnected" } });
  });
  await page.goto("/tasks?view=routines");
  await pickTaskHistory(page);
  const card = page.locator(".scheduled-routine").filter({ hasText: "Fintech Pulse" });
  await card.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(card).toContainText("Enabled");
  await expect(card.getByRole("button", { name: "Confirming…", exact: true })).toBeDisabled();
  release();
  await expect(card.getByRole("alert")).toContainText("Scheduler disconnected");
  await expect(card.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
});

test("routine search retains all matching history and fits a phone", async ({ page }) => {
  await setup(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tasks?view=routines");
  await pickTaskHistory(page);
  await page.getByRole("searchbox", { name: "Search tasks" }).fill("Research from run 2.");
  await expect(page.getByText("19 runs", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /View run 2 / })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});


test("confirmed pause is reversible", async ({ page }) => {
  await setup(page);
  let writes = 0;
  await page.route("**/api/tasks/routines", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    writes++;
    const request = route.request().postDataJSON();
    await route.fulfill({ json: { routine: { ...schedule, enabled: request.enabled } } });
  });
  await page.goto("/tasks?view=routines");
  await pickTaskHistory(page);
  const card = page.locator(".scheduled-routine").filter({ hasText: "Fintech Pulse" });
  await card.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(card.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
  await expect(card.locator(".routine-state")).toHaveText("Paused");
  expect(writes).toBe(1);
  await card.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(card.locator(".routine-state")).toHaveText("Enabled");
  expect(writes).toBe(2);
});


test("compact workflow chooser changes history and clears the previous outcome", async ({ page }) => {
  await setup(page);
  await page.route(/\/api\/tasks\?/, async (route) => {
    const run = (id: string, title: string, result: string, day: number) => ({ id, title, assignee: "fintech-pulse", status: "done", runtimeId, attachments: [], blockKind: null, blockReason: null, completedAt: `2026-09-0${day}T10:00:00Z`, createdAt: `2026-09-0${day}T09:00:00Z`, consecutiveFailures: 0, lastFailureError: null, lastHeartbeatAt: null, priority: 0, result, sessionId: null, startedAt: null, syncedAt: null });
    const tasks = [run("digest-a", "Fintech digest", "Latest digest result", 7), run("digest-b", "Fintech digest", "Older digest result", 6), run("report-a", "Weekly report", "Latest weekly report result", 5), run("report-b", "Weekly report", "Older weekly report result", 4)];
    await route.fulfill({ json: { board: { available: true, tasks, totalCount: tasks.length, syncedAt: new Date().toISOString() }, runtimes: [{ runtimeId, workspaceMode: "personal", displayName: "My Saad", isDefault: true }] } });
  });
  await page.goto("/tasks?view=routines");
  await pickTaskHistory(page);
  const chooser = page.getByLabel("Choose a workflow");
  await expect(chooser).toBeVisible();
  await page.getByLabel("Filter execution history").selectOption("failed");
  await expect(page.locator(".routine-result-preview")).toContainText("No runs have this outcome");
  await chooser.selectOption({ label: "Weekly report · 2 runs" });
  await expect(page.getByLabel("Filter execution history")).toHaveValue("all");
  await expect(page.locator(".routine-result-preview")).toContainText("Latest weekly report result");
  await page.getByRole("button", { name: /View run 2 / }).click();
  await expect(page.locator(".routine-result-preview")).toContainText("Older weekly report result");
  await page.setViewportSize({ width: 390, height: 844 });
  await chooser.selectOption({ label: "Fintech digest · 2 runs" });
  await expect(page.locator(".routine-result-preview")).toContainText("Latest digest result");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("failed schedule refresh preserves last known timing without actionable pause", async ({ page }) => {
  await setup(page);
  await page.goto("/tasks?view=routines");
  await pickTaskHistory(page);
  const card = page.locator(".scheduled-routine");
  await expect(card.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
  await expect(page.getByLabel("Choose a workflow")).toContainText("Produce today's fintech digest");
  await page.route("**/api/tasks/routines", (route) => route.fulfill({ status: 503, json: { error: "Scheduler unavailable" } }));
  await page.getByRole("button", { name: "Refresh schedules", exact: true }).click();
  await expect(page.getByRole("region", { name: "Scheduled routines", exact: true }).getByRole("alert")).toContainText("Showing the last schedules we could read.");
  await expect(card.locator(".routine-state")).toHaveText("Last known");
  await expect(card).toContainText("Next run");
  await expect(card.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0);
  await expect(page.getByText("Set something on repeat", { exact: true })).toHaveCount(0);
  await expect(page.locator(".routine-result-preview")).toContainText("Research from run 1.");
});

test("a real scheduled routine without repeated task cards has selectable output history", async ({ page }) => {
  await setup(page);
  const ai = { ...schedule, id: "3f884974d129", name: "AI & agent-platform daily research" };
  const runs = [{ id: "2026-09-08_09-00-00.md", at: "2026-09-08T09:00:00.000Z" }, { id: "2026-09-07_09-00-00.md", at: "2026-09-07T09:00:00.000Z" }];
  const reads: string[] = [];
  await page.route("**/api/tasks/routines", (route) => route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeName: "My Saad", available: true, canToggle: true, error: null, routines: [ai] }] } }));
  await page.route("**/api/tasks/routines/history?**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    reads.push(params.get("routineId")!);
    const selected = runs.find((run) => run.id === params.get("runId")) ?? runs[0];
    return route.fulfill({ json: { routineId: ai.id, limit: 20, runs, selectedRun: { ...selected, body: `# Cron Job: AI research\n\n**Job ID:** ${ai.id}\n\n## Prompt\n\nResearch.\n\n## Response\n\n${selected.id === runs[0].id ? "Latest scheduler output." : "Earlier scheduler output."}`, truncated: false } } });
  });
  await page.goto("/tasks?view=routines");
  await expect(page.getByLabel("Choose a workflow")).toContainText(ai.name);
  await expect(page.locator(".routine-result-preview")).toContainText("Latest scheduler output.");
  await expect(page.locator(".routine-result-preview .routine-state")).toHaveText("Saved output");
  await page.getByRole("button", { name: /View scheduled run 2/ }).click();
  await expect(page.locator(".routine-result-preview")).toContainText("Earlier scheduler output.");
  await page.route("**/api/tasks/routines", (route) => route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeName: "My Saad", available: true, canToggle: true, error: null, routines: [ai, { ...ai, id: "abcdef123456", name: "A different routine", lastRunAt: "2026-09-10T09:00:00Z" }] }] } }));
  await page.getByRole("button", { name: "Refresh schedules", exact: true }).click();
  await expect(page.getByRole("heading", { name: "A different routine", exact: true })).toBeVisible();
  await expect(page.getByLabel("Choose a workflow")).toHaveValue(`schedule:${runtimeId}:default:default:${ai.id}`);
  await expect(page.locator(".routine-result-preview")).toContainText("Earlier scheduler output.");
  await page.getByLabel("Choose a workflow").selectOption({ label: "Produce today's fintech digest · 19 runs" });
  await expect(page.locator(".routine-result-preview")).toContainText("Research from run 1.");
  await page.locator(".scheduled-routine").filter({ hasText: ai.name }).getByRole("button", { name: "View results", exact: true }).click();
  await expect(page.locator(".routine-result-preview")).toContainText("Latest scheduler output.");
  expect(reads.every((id) => id === ai.id)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("silent scheduled runs show no-report state and output failures can be retried", async ({ page }) => {
  await setup(page);
  const ai = { ...schedule, id: "3f884974d129", name: "AI & agent-platform daily research" };
  await page.route("**/api/tasks/routines", (route) => route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeName: "My Saad", available: true, canToggle: true, error: null, routines: [ai] }] } }));
  let failed = true;
  const run = { id: "2026-09-08_09-00-00.md", at: null, localTime: "2026-09-08 09:00:00" };
  await page.route("**/api/tasks/routines/history?**", (route) => failed ? route.fulfill({ status: 503, json: { error: "Output store temporarily unavailable" } }) : route.fulfill({ json: { routineId: ai.id, limit: 20, runs: [run], selectedRun: { ...run, body: `# Cron Job: AI research\n\n**Job ID:** ${ai.id}\n\n## Prompt\n\nPRIVATE PROMPT INSTRUCTIONS\n\n## Response\n\n[SILENT]`, truncated: false } } }));
  await page.goto("/tasks?view=routines");
  await expect(page.locator(".routine-result-preview").getByRole("alert")).toContainText("Output store temporarily unavailable");
  failed = false;
  await page.getByRole("button", { name: "Retry output", exact: true }).click();
  await expect(page.locator(".routine-result-preview")).toContainText("No new report this run.");
  await expect(page.locator(".routine-result-preview .routine-state")).toHaveText("Scheduled run record");
  await expect(page.getByLabel("Filter execution history")).toHaveCount(0);
  await expect(page.locator(".routine-result-preview").getByText("PRIVATE PROMPT INSTRUCTIONS", { exact: true })).toBeHidden();
  await page.getByText("View full run record", { exact: true }).click();
  await expect(page.locator(".routine-result-preview").getByText("PRIVATE PROMPT INSTRUCTIONS", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /View scheduled run 1/ })).toContainText("scheduler time");
});

test("a late scheduler response cannot overwrite the task history selected meanwhile", async ({ page }) => {
  await setup(page);
  let release!: () => void;
  let started = false;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/tasks/routines/history?**", async (route) => {
    started = true;
    await waiting;
    await route.fulfill({ json: { routineId: schedule.id, limit: 20, runs: [], selectedRun: null } });
  });
  await page.goto("/tasks?view=routines");
  await expect.poll(() => started).toBe(true);
  await pickTaskHistory(page);
  await expect(page.locator(".routine-result-preview")).toContainText("Research from run 1.");
  release();
  await expect(page.locator(".routine-result-preview")).toContainText("Research from run 1.");
  await expect(page.getByLabel("Choose a workflow")).toHaveValue(/^task:/);
});

test("same job IDs in two Agent profiles keep actions and results scoped", async ({ page }) => {
  await setup(page);
  const researcher = "00000000-0000-4000-8000-000000000002";
  const writer = "00000000-0000-4000-8000-000000000003";
  const writes: Record<string, unknown>[] = [];
  const scopes = [{ profile: "researcher", installationId: researcher, agentName: "Researcher" }, { profile: "writer", installationId: writer, agentName: "Writer" }];
  await page.route("**/api/tasks/routines", async (route) => {
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON(); writes.push(body);
      return route.fulfill({ json: { routine: { ...schedule, id: "same", profile: "writer", installationId: writer, enabled: false } } });
    }
    return route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: scopes.map(scope => ({ ...scope, runtimeId, runtimeName: "My Saad", available: true, canToggle: true, canRun: true, canRemove: false, canAdd: true, error: null, routines: [{ ...schedule, ...scope, id: "same", name: "Shared name" }] })) } });
  });
  const historyRequests: string[] = [];
  await page.route("**/api/tasks/routines/history?**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    historyRequests.push(params.get("installationId") ?? "default");
    return route.fulfill({ json: { installationId: params.get("installationId"), routineId: "same", runs: [], selectedRun: null, limit: 20 } });
  });
  await page.goto("/tasks?view=routines");
  const writerCard = page.locator(".scheduled-routine").filter({ hasText: "Executor: Writer" });
  const researcherCard = page.locator(".scheduled-routine").filter({ hasText: "Executor: Researcher" });
  await writerCard.getByRole("button", { name: "Pause", exact: true }).click();
  expect(writes).toEqual([{ runtimeId, installationId: writer, routineId: "same", enabled: false }]);
  await expect(writerCard.locator(".routine-state")).toHaveText("Paused");
  await expect(researcherCard.locator(".routine-state")).toHaveText("Enabled");
  await writerCard.getByRole("button", { name: "View results" }).click();
  await expect.poll(() => historyRequests.at(-1)).toBe(writer);
});

test("new routine form submits the selected Agent and preserves a failed draft", async ({ page }) => {
  await setup(page);
  const installationId = "00000000-0000-4000-8000-000000000002";
  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/tasks/routines", async (route) => {
    if (route.request().method() === "POST") { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 502, json: { error: "Creation could not be confirmed. Refresh before creating another." } }); }
    return route.fulfill({ json: { checkedAt: new Date().toISOString(), runtimes: [{ runtimeId, runtimeName: "My Saad", installationId, profile: "researcher", agentName: "Researcher", available: true, canAdd: true, canToggle: true, error: null, routines: [] }] } });
  });
  await page.goto("/tasks?view=routines");
  await page.getByRole("button", { name: "New routine", exact: true }).click();
  await page.getByLabel("Routine name", { exact: true }).fill("Morning research");
  await page.getByLabel("Schedule", { exact: true }).fill("0 9 * * *");
  await page.getByLabel("Task instructions", { exact: true }).fill("Summarize new papers.");
  await page.getByRole("button", { name: "Create routine", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Creation could not be confirmed" })).toBeVisible();
  expect(writes).toEqual([{ runtimeId, installationId, op: "add", name: "Morning research", schedule: "0 9 * * *", prompt: "Summarize new papers." }]);
  await expect(page.getByLabel("Task instructions", { exact: true })).toHaveValue("Summarize new papers.");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: "/tmp/hermes-profile-routine-create-mobile.png", fullPage: true });
});
