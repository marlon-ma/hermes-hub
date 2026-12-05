import assert from "node:assert/strict";
import test from "node:test";

import { initialTaskTab, needsPerson, resultSnippet, runOutcome, sectionize } from "./board-sections.ts";
import type { KanbanTask } from "./kanban-types.ts";

const RUNTIME = "00000000-0000-4000-8000-0000000000a1";

function task(overrides: Partial<KanbanTask> & { id: string }): KanbanTask {
  return {
    assignee: "digest", attachments: [], blockKind: null, blockReason: null, completedAt: null,
    consecutiveFailures: 0, createdAt: "2026-09-01T08:00:00Z", lastFailureError: null,
    lastHeartbeatAt: null, priority: 0, result: null, runtimeId: RUNTIME, sessionId: null,
    startedAt: null, status: "todo", syncedAt: null, title: "One-off", ...overrides,
  };
}

test("sectionize: the same title run after run becomes one routine, out of the main sections", () => {
  const sections = sectionize([
    task({ id: "d1", title: "Daily digest", status: "done", createdAt: "2026-09-01T08:00:00Z", completedAt: "2026-09-01T08:10:00Z" }),
    task({ id: "d2", title: "Daily digest", status: "done", createdAt: "2026-09-02T08:00:00Z", completedAt: "2026-09-02T08:10:00Z" }),
    task({ id: "d3", title: "Daily digest", status: "running", createdAt: "2026-09-03T08:00:00Z" }),
    task({ id: "x1", title: "Write the pricing memo", status: "done", completedAt: "2026-09-02T12:00:00Z" }),
  ]);
  assert.equal(sections.routines.length, 1);
  assert.equal(sections.routines[0].latest.id, "d3");
  assert.deepEqual(sections.routines[0].runs.map((run) => run.id), ["d3", "d2", "d1"]);
  assert.equal(sections.routines[0].lastDone?.id, "d2");
  assert.deepEqual(sections.routines[0].outcomes, ["live", "ok", "ok"]);
  assert.equal(sections.routineRunCount, 3);
  assert.deepEqual(sections.justFinished.map((entry) => entry.id), ["x1"]);
  assert.deepEqual(sections.running, []);
});

test("sectionize: one scheduled task is queued work, not proof of recurrence", () => {
  const sections = sectionize([task({ id: "s1", title: "Weekly review", status: "scheduled" })]);
  assert.equal(sections.routines.length, 0);
  assert.deepEqual(sections.ready.map((entry) => entry.id), ["s1"]);
});

test("sectionize: only explicit requests for input need the user; dependencies remain visible", () => {
  const sections = sectionize([
    task({ id: "f1", title: "Refresh the watchlist", status: "ready", consecutiveFailures: 2, lastFailureError: "503", createdAt: "2026-09-03T09:00:00Z" }),
    task({ id: "b1", title: "Confirm corridors", status: "blocked", blockKind: "needs_input", createdAt: "2026-09-01T09:00:00Z" }),
    task({ id: "dep", title: "Publish the digest", status: "blocked", blockKind: "dependency" }),
    task({ id: "r1", title: "Collect overnight activity", status: "running", consecutiveFailures: 1 }),
  ]);
  assert.deepEqual(sections.needsYou.map((entry) => entry.id), ["b1"]);
  assert.deepEqual(sections.running.map((entry) => entry.id), ["r1"]);
  assert.deepEqual(sections.todo, []);
  assert.deepEqual(sections.ready.map((entry) => entry.id), ["f1"], "retrying tasks stay queued");
  assert.deepEqual(sections.waiting.map((entry) => entry.id), ["dep"]);
});

test("sectionize: a blocked routine run surfaces in needs-you and stays in its series", () => {
  const sections = sectionize([
    task({ id: "d1", title: "Daily digest", status: "done", createdAt: "2026-09-01T08:00:00Z" }),
    task({ id: "d2", title: "Daily digest", status: "blocked", blockKind: "needs_input", createdAt: "2026-09-02T08:00:00Z" }),
  ]);
  assert.deepEqual(sections.needsYou.map((entry) => entry.id), ["d2"]);
  assert.equal(sections.routines[0].runs.length, 2);
});

test("sectionize: two one-off cards with the same title under one agent do fold (the runtime keeps recurring titles identical on purpose)", () => {
  const sections = sectionize([
    task({ id: "s1", title: "Fix the build", status: "done" }),
    task({ id: "s2", title: "Fix the build", status: "todo" }),
  ]);
  assert.equal(sections.routines.length, 1);
});

test("sectionize: archived cards are ignored everywhere and series need the same agent", () => {
  const sections = sectionize([
    task({ id: "a1", title: "Daily digest", status: "archived" }),
    task({ id: "a2", title: "Daily digest", status: "done", assignee: "other" }),
  ]);
  assert.equal(sections.routines.length, 0);
  assert.deepEqual(sections.justFinished.map((entry) => entry.id), ["a2"]);
});

test("sectionize: in-flight sections sort by priority then newest, triage folds into todo", () => {
  const sections = sectionize([
    task({ id: "t1", title: "Alpha", status: "todo", priority: 0, createdAt: "2026-09-03T08:00:00Z" }),
    task({ id: "t2", title: "Beta", status: "triage", priority: 5, createdAt: "2026-09-01T08:00:00Z" }),
    task({ id: "t3", title: "Gamma", status: "todo", priority: 0, createdAt: "2026-09-02T08:00:00Z" }),
  ]);
  assert.deepEqual(sections.todo.map((entry) => entry.id), ["t2", "t1", "t3"]);
});

test("needsPerson / runOutcome edge cases", () => {
  assert.equal(needsPerson(task({ id: "x", status: "done", consecutiveFailures: 3 })), false);
  assert.equal(needsPerson(task({ id: "x", status: "blocked", blockKind: null })), false);
  assert.equal(runOutcome(task({ id: "x", status: "done" })), "ok");
  assert.equal(runOutcome(task({ id: "x", status: "todo", consecutiveFailures: 1 })), "failed");
  assert.equal(runOutcome(task({ id: "x", status: "ready" })), "pending");
});

test("resultSnippet: first meaningful line, markdown stripped, bounded", () => {
  assert.equal(resultSnippet("# Summary\n\n**8 items**, 3 primary sources\nmore"), "8 items, 3 primary sources");
  assert.equal(resultSnippet("# Only a heading"), "Only a heading");
  assert.equal(resultSnippet("\n\n- **8 items**, 3 sources"), "8 items, 3 sources");
  assert.equal(resultSnippet(null), null);
  assert.equal(resultSnippet("   "), null);
  const long = resultSnippet("x".repeat(300), 20);
  assert.equal(long?.length, 20);
  assert.ok(long?.endsWith("…"));
});


test("operational blockers stay visible without asking the user to fix the runtime", () => {
  for (const blockKind of ["dependency", "capability", "transient", null] as const) {
    const entry = task({ id: String(blockKind), status: "blocked", blockKind, consecutiveFailures: 2 });
    assert.equal(needsPerson(entry), false);
    assert.deepEqual(sectionize([entry]).waiting.map((item) => item.id), [entry.id]);
  }
});


test("review and unrecognized native states remain visible in distinct sections", () => {
  const sections = sectionize([
    task({ id: "review", title: "Check research", status: "review" }),
    task({ id: "unknown", title: "Future worker state", status: "unknown", nativeStatus: "future_state" }),
  ]);
  assert.deepEqual(sections.review.map((entry) => entry.id), ["review"]);
  assert.deepEqual(sections.unknown.map((entry) => entry.id), ["unknown"]);
  assert.equal(sections.unknown[0].nativeStatus, "future_state");
  assert.deepEqual(sections.waiting, []);
});

 test("native planning roots stay out of completed deliverables and repeated work",()=>{
 const root=task({id:"root",status:"done",swarmPlanning:true});
 const sections=sectionize([root,task({id:"worker",status:"ready"})]);
 assert.deepEqual(sections.plans,[root]);assert.equal(sections.justFinished.length,0);assert.equal(sections.routines.length,0);
 });

test("repeated capability blocks in triage stay actionable, not silently queued", () => {
  const stopped = task({id:"loop", status:"triage", blockKind:"capability", blockReason:"Missing cronjob"});
  const sections = sectionize([stopped, task({id:"ordinary",title:"Other task",status:"triage"})]);
  assert.deepEqual(sections.waiting.map(t => t.id), ["loop"]);
  assert.deepEqual(sections.todo.map(t => t.id), ["ordinary"]);
  assert.equal(needsPerson(task({id:"running",status:"running",blockKind:"needs_input"})), false);
});

// A repeated input block is native triage, but Reply must still reach the composer.
test("reply opens thread for blocked and triage input; system issues open result", () => {
  for (const status of ["blocked", "triage"] as const) {
    assert.equal(initialTaskTab(task({id:"a",status,blockKind:"needs_input",blockReason:"Which date?"})), "thread");
    assert.equal(initialTaskTab(task({id:"b",status,blockKind:"capability",blockReason:"Missing cronjob"})), "result");
  }
});
