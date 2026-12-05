import assert from "node:assert/strict";
import test from "node:test";

// The pure half lives in the core module; the `agent-attention` barrel only
// adds a `server-only` guard that node --test cannot resolve.
import { agentActivity, attentionChip } from "./agent-attention-core.ts";
import type { KanbanTask } from "./kanban-types.ts";

function task(overrides: Partial<KanbanTask>): KanbanTask {
  return {
    assignee: "digest",
    attachments: [],
    blockKind: null,
    blockReason: null,
    completedAt: null,
    consecutiveFailures: 0,
    createdAt: "2026-09-01T08:00:00.000Z",
    id: overrides.id ?? "t1",
    lastFailureError: null,
    lastHeartbeatAt: null,
    priority: 0,
    result: null,
    runtimeId: "rt",
    sessionId: null,
    startedAt: null,
    status: "todo",
    syncedAt: null,
    title: "Task",
    ...overrides,
  };
}

test("attentionChip stays silent for a healthy board", () => {
  assert.equal(attentionChip([task({ status: "done" }), task({ id: "t2", status: "running" })], false), null);
});

test("attentionChip ranks stopped above needs-you above failing above schedule", () => {
  const stopped = task({ consecutiveFailures: 2 });
  const blocked = task({ id: "t2", status: "blocked", blockKind: "needs_input" });
  const failing = task({ id: "t3", consecutiveFailures: 1 });
  assert.equal(attentionChip([blocked, stopped, failing], true)?.kind, "stopped");
  assert.equal(attentionChip([blocked, failing], true)?.kind, "needs_you");
  assert.equal(attentionChip([failing], true)?.kind, "failing");
  assert.equal(attentionChip([], true)?.kind, "schedule");
});

test("attentionChip ignores dependency blocks and archived cards", () => {
  const waiting = task({ status: "blocked", blockKind: "dependency" });
  const archived = task({ id: "t2", status: "archived", consecutiveFailures: 5 });
  assert.equal(attentionChip([waiting, archived], false), null);
});

test("agentActivity picks the newest completion and counts open cards", () => {
  const activity = agentActivity([
    task({ id: "a", status: "done", completedAt: "2026-09-01T10:00:00.000Z", title: "Older" }),
    task({ id: "b", status: "done", completedAt: "2026-09-02T10:00:00.000Z", title: "Weekly digest" }),
    task({ id: "c", status: "running" }),
    task({ id: "d", status: "blocked", blockKind: "needs_input" }),
    task({ id: "e", status: "archived" }),
    task({ id: "f", status: "done", completedAt: null, title: "No timestamp" }),
  ]);
  assert.deepEqual(activity, {
    lastCompletedAt: "2026-09-02T10:00:00.000Z",
    lastCompletedTitle: "Weekly digest",
    openCount: 2,
  });
});

test("agentActivity on an empty board reports nothing finished and nothing open", () => {
  assert.deepEqual(agentActivity([]), { lastCompletedAt: null, lastCompletedTitle: null, openCount: 0 });
});
