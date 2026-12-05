import assert from "node:assert/strict";
import test from "node:test";
import { routineOutputContent } from "./routine-output-content.ts";
const prefix = "# Cron Job: AI research\n\n**Job ID:** 3f884974d129\n\n## Prompt\n\nResearch updates.\n## Output\nDo not confuse this instruction with a report.";

test("the scheduler response is separate from prompt and nested output instructions", () => {
  const record = `${prefix}\n\n## Response\n\n# Actual findings\n\nA new release.`;
  assert.deepEqual(routineOutputContent(record), { kind: "response", body: "# Actual findings\n\nA new release.", record });
});

test("the trailing response identifies SILENT without presenting the prompt as a report", () => {
  const record = `${prefix}\n\n## Response\n\n[SILENT]\n`;
  const result = routineOutputContent(record);
  assert.equal(result.kind, "silent");
  assert.equal(result.body, "");
  assert.equal(result.record, record);
});

test("legacy receipts remain run records and truncated prompt wrappers are not results", () => {
  const receipt = "# Cron Job: Former schedule\n\nCreated t_123 (ready, assignee=fintech-pulse)";
  assert.deepEqual(routineOutputContent(receipt), { kind: "record", body: receipt, record: null });
  assert.deepEqual(routineOutputContent(prefix), { kind: "record", body: "", record: prefix });
});

test("failed or truncated records cannot promote prompt examples into a report", () => {
  const failed = `# Cron Job: Research (FAILED)\n\n**Job ID:** 3f884974d129\n\n## Prompt\n\nExample\n## Response\n\nExample only.\n\n## Error\n\nConnection failed.`;
  assert.equal(routineOutputContent(failed).kind, "failed");
  assert.equal(routineOutputContent(failed).body, "");
  const partial = `${prefix}\n\n## Response\n\nExample cut off`;
  assert.equal(routineOutputContent(partial, true).kind, "record");
  assert.equal(routineOutputContent(partial, true).body, "");
});

test("ambiguous repeated envelope markers retain the complete record", () => {
  const ambiguous = `${prefix}\n\n## Response\n\nOpening of the report.\n\n## Response\n\nContinuation.`;
  assert.deepEqual(routineOutputContent(ambiguous), { kind: "record", body: "", record: ambiguous });
});

test("runtime silence directives on the first or last line are not reports", () => {
  for (const value of ["no_reply", "NO REPLY", "silent", "[silent]", "NO_REPLY\nInternal note", "Internal note\n[SILENT]"]) {
    assert.equal(routineOutputContent(`${prefix}\n\n## Response\n\n${value}`).kind, "silent");
  }
  assert.equal(routineOutputContent(`${prefix}\n\n## Response\n\nThe document describes NO_REPLY behavior.`).kind, "response");
});
