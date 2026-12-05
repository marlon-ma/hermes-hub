import assert from "node:assert/strict";
import test from "node:test";
import { officeAgentIdForDisplayName } from "./office-agent-id.ts";

test("accepts names the office presence matcher accepts", () => {
  assert.equal(officeAgentIdForDisplayName("saad"), "saad");
  assert.equal(officeAgentIdForDisplayName("Report-Bot_2"), "Report-Bot_2");
  assert.equal(officeAgentIdForDisplayName("  saad  "), "saad"); // trimmed
  assert.equal(officeAgentIdForDisplayName("a"), "a"); // single char
  assert.equal(officeAgentIdForDisplayName("x".repeat(64)), "x".repeat(64)); // max length
});

test("rejects names the office could never carry", () => {
  const cases = [
    "", // empty
    "   ", // whitespace only
    "Daily Digest", // space
    "saad!", // punctuation
    "-saad", // leading separator
    "_saad", // leading separator
    "研究员", // non-ASCII
    "x".repeat(65), // over the 64-char limit
  ];
  for (const name of cases) {
    assert.equal(officeAgentIdForDisplayName(name), null, JSON.stringify(name));
  }
});
