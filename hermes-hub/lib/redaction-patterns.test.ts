import assert from "node:assert/strict";
import test from "node:test";
import { luhnValid, redactContent } from "./redaction-patterns.ts";

test("luhnValid accepts real card numbers and rejects bad check digits", () => {
  assert.equal(luhnValid("4242424242424242"), true);
  assert.equal(luhnValid("4242424242424241"), false);
  assert.equal(luhnValid("123"), false);
});

test("redactContent masks pasted emails and counts them", () => {
  const result = redactContent("Reach me at test@example.com, or test2@example.com.");
  assert.ok(result.replacements >= 2);
  assert.match(result.redacted, /\[REDACTED:email\]/);
  assert.ok((result.counts.email ?? 0) >= 2);
  assert.ok(!result.redacted.includes("test@example.com"));
});

test("redactContent leaves plain prose alone", () => {
  const result = redactContent("The quarterly review is on Tuesday at 10am.");
  assert.equal(result.replacements, 0);
  assert.equal(result.redacted, "The quarterly review is on Tuesday at 10am.");
});
