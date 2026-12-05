import assert from "node:assert/strict";
import test from "node:test";
import { filterBrowserSessions, filterLearningCandidates, filterKnowledgeCards, privacyRequestStatus } from "./manage-views.ts";

test("browser filters distinguish live work from finished and failed sessions", () => {
  const sessions = [{ id: "waiting", status: "awaiting_approval", action: "Fill form", domain: "example.com", agentName: "Research" }, { id: "done", status: "completed", action: "Read news", domain: "news.com", agentName: "Research" }, { id: "failed", status: "failed", action: "Open", domain: "example.com", agentName: "Research" }];
  assert.deepEqual(filterBrowserSessions(sessions, "active", "").map((row) => row.id), ["waiting"]);
  assert.deepEqual(filterBrowserSessions(sessions, "all", " NEWS ").map((row) => row.id), ["done"]);
  assert.deepEqual(filterBrowserSessions(sessions, "failed", "").map((row) => row.id), ["failed"]);
});

test("review filters keep submissions, requested edits, and approved items separate", () => {
  const candidates = ["submitted", "needs_changes", "approved", "published", "rejected"].map((status) => ({ status, title: status, summary: "Team guidance" }));
  assert.deepEqual(filterLearningCandidates(candidates, "submitted", "").map((row) => row.status), ["submitted"]);
  assert.deepEqual(filterLearningCandidates(candidates, "needs_changes", "team").map((row) => row.status), ["needs_changes"]);
  assert.equal(filterLearningCandidates(candidates, "all", "not found").length, 0);
});

test("knowledge browsing combines category and freshness filters without losing source data", () => {
  const items = [{ kind: "workflow", reviewDue: true }, { kind: "instruction", reviewDue: true }, { kind: "workflow", reviewDue: false }];
  assert.deepEqual(filterKnowledgeCards(items, "workflow", true), [items[0]]);
  assert.equal(filterKnowledgeCards(items, "", false).length, 3);
  assert.equal(items.length, 3);
});

test("expired or invalid privacy grants are never presented as actionable", () => {
  const now = Date.parse("2026-09-07T12:00:00Z");
  assert.equal(privacyRequestStatus({ status: "pending", expires_at: "2026-09-07T11:00:00Z" }, now), "expired");
  assert.equal(privacyRequestStatus({ status: "approved", expires_at: "invalid" }, now), "expired");
  assert.equal(privacyRequestStatus({ status: "revoked", expires_at: "invalid" }, now), "revoked");
  assert.equal(privacyRequestStatus({ status: "approved", expires_at: "2026-09-07T13:00:00Z" }, now), "approved");
});
