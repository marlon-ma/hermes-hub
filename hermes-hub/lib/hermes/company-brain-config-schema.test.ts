import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPANY_BRAIN_CONFIG,
  parseCompanyBrainConfig,
} from "./company-brain-config-schema.ts";

test("the shipped default config parses clean", () => {
  assert.ok(parseCompanyBrainConfig(DEFAULT_COMPANY_BRAIN_CONFIG));
});

test("malformed configs are rejected instead of partially applied", () => {
  assert.equal(parseCompanyBrainConfig(null), null);
  assert.equal(parseCompanyBrainConfig({}), null);
  assert.equal(parseCompanyBrainConfig("config"), null);
});

test("redact_secrets cannot be turned off by a caller", () => {
  const unsafe = {
    ...DEFAULT_COMPANY_BRAIN_CONFIG,
    safety: { ...DEFAULT_COMPANY_BRAIN_CONFIG.safety, redact_secrets: false },
  };
  assert.equal(parseCompanyBrainConfig(unsafe), null);
});

test("out-of-range safety ceilings are rejected", () => {
  const unsafe = {
    ...DEFAULT_COMPANY_BRAIN_CONFIG,
    runtime: { ...DEFAULT_COMPANY_BRAIN_CONFIG.runtime, tool_output_max_bytes: 100 },
  };
  assert.equal(parseCompanyBrainConfig(unsafe), null);
});
