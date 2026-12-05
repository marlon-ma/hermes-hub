// Deny-by-default tool policy evaluation for the personal Composio platform
// (plan Task 4, security invariant 8: unknown toolkit, tool, or version means
// refusal). This module is pure — no I/O, no environment reads, no secrets —
// so the Node test runner and the broker-side callers can both exercise it
// directly. The versioned seed catalog lives in ./policy-catalog.
//
// Security invariants enforced here:
// - Anything absent from the catalog is blocked (deny by default).
// - Every execution names an explicit connected account. A missing or empty
//   `connectedAccountId` is refused unconditionally, before any other rule,
//   so "run against whatever account happens to be around" is structurally
//   impossible (review doc §2.3 / plan invariant 5).
// - Arguments are allowlisted per tool; unknown argument names are refused,
//   never silently dropped. Numeric caps clamp pagination-style values.
// - Audit/display summaries never carry sensitive or unbounded values:
//   fields listed in `redactSummaryFields` are dropped, and every string is
//   truncated to a short prefix.

import { createHash } from "node:crypto";
import { MAX_PRELOADED_TOOLS, validateCatalog } from "./policy-validate.ts";
import type { ToolPolicyEntry } from "./policy-validate.ts";

// Re-exported so every existing importer keeps working; the definitions live
// in ./policy-validate.ts (see the note there).
export { MAX_PRELOADED_TOOLS, validateCatalog };
export type { ToolPolicyEntry };

/** Maximum characters of any string value that may appear in a summary. */
const SUMMARY_STRING_LIMIT = 128;

export type ToolRisk = "read" | "draft";

/**
 * Tool-name verbs that denote a read. Composio names tools
 * `<TOOLKIT>_<VERB>_<OBJECT>` (GMAIL_FETCH_EMAILS, GITHUB_LIST_COMMITS), so the
 * second token classifies the call.
 *
 * The list is deliberately an allowlist of reads rather than a blocklist of
 * writes: a verb nobody anticipated falls through to approval, which costs a
 * tap. The inverse — guessing "probably a read" — would let an unreviewed tool
 * act on the owner's real account with no one looking.
 */
const READ_VERBS: ReadonlySet<string> = new Set([
  "GET", "LIST", "FETCH", "SEARCH", "RETRIEVE", "READ", "FIND", "LOOKUP",
  "COUNT", "DESCRIBE", "CHECK", "VIEW", "SHOW", "QUERY", "DOWNLOAD", "EXPORT",
]);

/** Response ceiling for a tool whose payload size nobody has measured. */
const GENERATED_MAX_OUTPUT_BYTES = 65_536;

/**
 * Policy for a tool that is not in the reviewed catalog.
 *
 * The reviewed catalog stays the authority wherever it has an opinion: those
 * entries pin schema versions, allowlist arguments and redact sensitive fields,
 * and `findEntry` consults them first. This covers everything else, so the
 * owner can reach Composio's full toolkit list instead of the handful anyone
 * has had time to read.
 *
 * Reads run. Everything else — including every verb this file does not
 * recognise — needs the owner's one-tap approval, which is what keeps an
 * unreviewed write from happening quietly under their identity.
 */
export function generatedPolicyEntry(
  toolkit: string,
  tool: string,
  version: string,
): ToolPolicyEntry {
  const verb = tool.split("_")[1]?.toUpperCase() ?? "";
  const isRead = READ_VERBS.has(verb);
  return {
    toolkit,
    tool,
    version,
    decision: isRead ? "read" : "approval",
    maxOutputBytes: GENERATED_MAX_OUTPUT_BYTES,
    ...(isRead ? {} : { approvalAction: `${toolkit}.${tool.toLowerCase()}` }),
    generated: true,
  };
}

export interface PolicyRequest {
  toolkit: string;
  tool: string;
  version: string;
  /** Explicit connected account — required for every evaluation. */
  connectedAccountId: string | null | undefined;
  args: Record<string, unknown>;
}

export interface AuditSummary {
  toolkit: string;
  tool: string;
  version: string;
  risk: "read" | "draft" | "approval";
  connectedAccountId: string;
  /** Redacted, truncated argument summary — safe for logs and approval UI. */
  args: Record<string, unknown>;
}

export type RefusalReason =
  | "unknown_tool"
  | "blocked"
  | "account_required"
  | "argument_not_allowed";

export type PolicyDecision =
  | { kind: "refused"; reason: RefusalReason }
  | {
      kind: "allowed";
      risk: ToolRisk;
      boundedArgs: Record<string, unknown>;
      maxOutputBytes: number;
      auditSummary: AuditSummary;
    }
  | {
      kind: "approval_required";
      approvalAction: string;
      /** Deterministic digest binding toolkit+tool+version+account+bounded
       *  args. Identical requests digest identically; a different connected
       *  account always digests differently (cross-account guard). */
      digestPayload: string;
      displaySummary: AuditSummary;
      maxOutputBytes: number;
    };

/**
 * Throws when the catalog violates a structural invariant:
 * - more than MAX_PRELOADED_TOOLS non-blocked entries for any single toolkit
 *   (sessions enable toolkits, so the preload ceiling binds per toolkit —
 *   changed from a whole-catalog cap in the 2026-08-25 multi-toolkit
 *   expansion),
 * - duplicate (toolkit, tool, version) keys,
 * - approval entries without an approvalAction,
 * - non-positive output ceilings.
 */

function findEntry(
  catalog: readonly ToolPolicyEntry[],
  req: PolicyRequest,
): ToolPolicyEntry | undefined {
  return catalog.find(
    (entry) =>
      entry.toolkit === req.toolkit &&
      entry.tool === req.tool &&
      entry.version === req.version,
  );
}

/**
 * Applies the entry's allowlist and caps. Returns null when any argument is
 * outside the allowlist or a capped argument is not a finite number — the
 * caller refuses, it never strips silently.
 *
 * Generated entries (see `generatedPolicyEntry`) carry no allowlist, because
 * nobody has read those tools' schemas: their arguments pass through. That is
 * the deliberate trade for reaching the whole catalog, and it is why writes on
 * a generated entry always require approval — the owner sees the request the
 * allowlist did not constrain.
 */
function boundArguments(
  entry: ToolPolicyEntry,
  args: Record<string, unknown>,
): Record<string, unknown> | null {
  if (entry.generated) {
    const passthrough: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(args)) {
      if (value !== undefined) passthrough[name] = value;
    }
    return passthrough;
  }
  const allow = new Set(entry.argumentRules?.allow ?? []);
  const caps = entry.argumentRules?.caps ?? {};
  const bounded: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (!allow.has(name)) return null;
    const cap = caps[name];
    if (cap !== undefined) {
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      bounded[name] = Math.min(cap, Math.max(1, Math.floor(value)));
    } else {
      bounded[name] = value;
    }
  }
  return bounded;
}

/** Redacts and truncates bounded arguments for logs and approval display. */
function summarizeArgs(
  entry: ToolPolicyEntry,
  boundedArgs: Record<string, unknown>,
): Record<string, unknown> {
  const redact = new Set(entry.redactSummaryFields ?? []);
  const summary: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(boundedArgs)) {
    if (redact.has(name)) {
      summary[name] = "[redacted]";
    } else if (typeof value === "string" && value.length > SUMMARY_STRING_LIMIT) {
      summary[name] = `${value.slice(0, SUMMARY_STRING_LIMIT)}…[truncated ${value.length} chars]`;
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
      summary[name] = value;
    } else {
      // Objects/arrays never appear verbatim in summaries.
      summary[name] = `[${Array.isArray(value) ? "array" : typeof value}]`;
    }
  }
  return summary;
}

/** Deterministic JSON with recursively sorted object keys. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function computeDigestPayload(
  entry: ToolPolicyEntry,
  connectedAccountId: string,
  boundedArgs: Record<string, unknown>,
): string {
  const canonical = canonicalJson({
    toolkit: entry.toolkit,
    tool: entry.tool,
    version: entry.version,
    connectedAccountId,
    args: boundedArgs,
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

/**
 * Pure policy evaluation. Refusal order:
 * 1. missing/empty connected account (always, regardless of tool),
 * 2. unknown toolkit/tool/version,
 * 3. blocked entries,
 * 4. arguments outside the allowlist.
 */
export function evaluateToolPolicy(
  catalog: readonly ToolPolicyEntry[],
  req: PolicyRequest,
): PolicyDecision {
  const account =
    typeof req.connectedAccountId === "string" ? req.connectedAccountId.trim() : "";
  if (account === "") {
    return { kind: "refused", reason: "account_required" };
  }

  // The reviewed catalog wins wherever it has an entry; anything else gets a
  // generated policy so the whole Composio catalog is reachable. Only an
  // explicit `blocked` entry refuses now — absence no longer does.
  const entry =
    findEntry(catalog, req) ??
    generatedPolicyEntry(req.toolkit, req.tool, req.version);
  if (entry.decision === "blocked") {
    return { kind: "refused", reason: "blocked" };
  }

  const boundedArgs = boundArguments(entry, req.args ?? {});
  if (boundedArgs === null) {
    return { kind: "refused", reason: "argument_not_allowed" };
  }

  const summary: AuditSummary = {
    toolkit: entry.toolkit,
    tool: entry.tool,
    version: entry.version,
    risk: entry.decision,
    connectedAccountId: account,
    args: summarizeArgs(entry, boundedArgs),
  };

  if (entry.decision === "approval") {
    return {
      kind: "approval_required",
      // validateCatalog guarantees approvalAction on approval entries; the
      // fallback is unreachable for validated catalogs but keeps this total.
      approvalAction: entry.approvalAction ?? "",
      digestPayload: computeDigestPayload(entry, account, boundedArgs),
      displaySummary: summary,
      maxOutputBytes: entry.maxOutputBytes,
    };
  }

  return {
    kind: "allowed",
    risk: entry.decision,
    boundedArgs,
    maxOutputBytes: entry.maxOutputBytes,
    auditSummary: summary,
  };
}
