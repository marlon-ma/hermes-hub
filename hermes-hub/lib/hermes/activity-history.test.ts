import assert from "node:assert/strict";
import test from "node:test";
import { activityEventHref, describeActivityEvent, historyFilters } from "./activity-history.ts";

test("protected action requests and decisions share the approval history filter", () => {
  const filter = historyFilters.find((entry) => entry.value === "approvals")!;
  for (const type of ["personal.action.requested", "approval.approved", "approval.denied", "privacy.requested"]) {
    assert.ok(filter.matches?.some((prefix) => type.startsWith(prefix)), type);
  }
  assert.equal(describeActivityEvent("personal.action.requested", {})?.title, "Requested confirmation for an action");
});

test("history events link to their current management surface", () => {
  assert.equal(activityEventHref("privacy.requested"), "/settings/access");
  assert.equal(activityEventHref("personal.action.requested"), "/home?workspace=personal&review=approvals");
  assert.equal(activityEventHref("approval.approved"), "/home?workspace=personal&review=approvals");
  assert.equal(activityEventHref("skills.installed"), "/skills");
  assert.equal(activityEventHref("memory.updated"), "/memory");
  assert.equal(activityEventHref("import.completed"), "/memory");
  assert.equal(activityEventHref("task.created"), "/tasks");
  assert.equal(activityEventHref("unrecognized.event"), null);
});
