// Versioned seed catalog for the personal Composio tool policy (plan Task 4,
// review doc §4). The catalog DATA lives in ./policy-catalog.json — the single
// source of truth shared with the Python execution broker
// (runtime-worker/personal_composio_broker.py, via HERMES_COMPOSIO_POLICY_FILE)
// so the two enforcement points cannot drift (review doc §3b Amendment 2).
// This module parses that JSON strictly, narrows it to ToolPolicyEntry[], and
// fails fast at import time on any structural problem. Anything absent from
// the catalog is blocked. Changes land via PR review only (see
// docs/COMPOSIO_POLICY.md for the checklist); the registry is deliberately
// not admin-editable in v1.
//
// Pilot scope (expanded 2026-08-25 by owner decision): the original GitHub
// set plus reviewed subsets for gmail, googlecalendar, slack, notion, and
// linear. The pattern holds across all six toolkits: reads are auto-allowed,
// content-producing-but-non-sending tools are `draft`, and every
// side-effectful write is approval-gated with message/body fields redacted
// from summaries. Destructive tools (deletes, trash, label surgery, arbitrary
// GraphQL like LINEAR_RUN_QUERY_OR_MUTATION) stay absent (= blocked), except
// approval-gated GOOGLECALENDAR_DELETE_EVENT.
//
// The earlier "no Google toolkits pending Task 16" hold was lifted by the
// owner on 2026-08-25 ("全部开"); the Task 16 provider review (Google consent
// screen + data-flow classification) still applies before any public/
// production rollout — this expansion is for the internal pilot.
//
// Tool slugs follow Composio's GITHUB_* convention (research notes
// 2026-08-24). Slugs mirror GitHub's REST operation names; re-verify each
// against the live Composio catalog (`GET /tools?toolkit_slug=github`)
// before first live execution — the "v1" version in the JSON is Hermes'
// policy review pin for the tool's schema, bumped whenever the reviewed
// argument surface changes.

import rawCatalog from "./policy-catalog.json" with { type: "json" };
import { validateCatalog } from "./policy-validate.ts";
import type { ToolPolicyEntry } from "./policy-validate.ts";

const DECISIONS = new Set(["read", "draft", "approval", "blocked"]);

// Strict key allowlists: an unrecognized key in the JSON is a parse error,
// never silently ignored — a typo like "argumentrules" must not turn an
// argument allowlist off. "description" is the one tolerated extra (optional
// human/broker-search text; not part of the TS policy surface).
const ENTRY_KEYS = new Set([
  "toolkit",
  "tool",
  "version",
  "decision",
  "maxOutputBytes",
  "argumentRules",
  "approvalAction",
  "redactSummaryFields",
  "description",
]);
const ARGUMENT_RULE_KEYS = new Set(["allow", "caps"]);

function fail(context: string, detail: string): never {
  throw new Error(`Composio policy catalog JSON: ${context}: ${detail}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringArray(value: unknown, context: string): string[] {
  if (!Array.isArray(value)) fail(context, "expected an array of strings");
  return value.map((item) => {
    if (typeof item !== "string" || item.length === 0) {
      fail(context, "expected non-empty strings");
    }
    return item;
  });
}

function parseEntry(value: unknown, index: number): ToolPolicyEntry {
  const context = `entry ${index}`;
  if (!isRecord(value)) fail(context, "expected an object");
  for (const key of Object.keys(value)) {
    if (!ENTRY_KEYS.has(key)) fail(context, `unknown key "${key}"`);
  }
  const { toolkit, tool, version, decision, maxOutputBytes } = value;
  if (typeof toolkit !== "string" || toolkit.length === 0) {
    fail(context, "toolkit must be a non-empty string");
  }
  if (typeof tool !== "string" || tool.length === 0) {
    fail(context, "tool must be a non-empty string");
  }
  if (typeof version !== "string" || version.length === 0) {
    fail(context, "version must be a non-empty string");
  }
  if (typeof decision !== "string" || !DECISIONS.has(decision)) {
    fail(context, "decision must be one of read/draft/approval/blocked");
  }
  if (typeof maxOutputBytes !== "number") {
    fail(context, "maxOutputBytes must be a number");
  }

  const entry: ToolPolicyEntry = {
    toolkit,
    tool,
    version,
    decision: decision as ToolPolicyEntry["decision"],
    maxOutputBytes,
  };

  if (value.argumentRules !== undefined) {
    const rules = value.argumentRules;
    if (!isRecord(rules)) fail(context, "argumentRules must be an object");
    for (const key of Object.keys(rules)) {
      if (!ARGUMENT_RULE_KEYS.has(key)) {
        fail(context, `unknown argumentRules key "${key}"`);
      }
    }
    const allow = parseStringArray(rules.allow, `${context} argumentRules.allow`);
    let caps: Record<string, number> | undefined;
    if (rules.caps !== undefined) {
      if (!isRecord(rules.caps)) fail(context, "argumentRules.caps must be an object");
      caps = {};
      for (const [name, cap] of Object.entries(rules.caps)) {
        if (typeof cap !== "number") {
          fail(context, `cap for "${name}" must be a number`);
        }
        caps[name] = cap;
      }
    }
    entry.argumentRules = caps === undefined ? { allow } : { allow, caps };
  }

  if (value.approvalAction !== undefined) {
    if (typeof value.approvalAction !== "string" || value.approvalAction.length === 0) {
      fail(context, "approvalAction must be a non-empty string");
    }
    entry.approvalAction = value.approvalAction;
  }

  if (value.redactSummaryFields !== undefined) {
    entry.redactSummaryFields = parseStringArray(
      value.redactSummaryFields,
      `${context} redactSummaryFields`,
    );
  }

  return entry;
}

function parseCatalog(raw: unknown): ToolPolicyEntry[] {
  if (!isRecord(raw)) fail("root", "expected an object");
  if (raw.catalogVersion !== 1) fail("root", "catalogVersion must be 1");
  if (!Array.isArray(raw.entries)) fail("root", "entries must be an array");
  return raw.entries.map((entry, index) => parseEntry(entry, index));
}

export const PERSONAL_TOOL_POLICY_CATALOG: readonly ToolPolicyEntry[] =
  parseCatalog(rawCatalog);

// Fail fast at import time: a malformed seed must never evaluate requests.
validateCatalog(PERSONAL_TOOL_POLICY_CATALOG);
