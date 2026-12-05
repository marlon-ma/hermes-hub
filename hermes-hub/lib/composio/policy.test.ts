import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PRELOADED_TOOLS,
  evaluateToolPolicy,
  validateCatalog,
} from "./policy.ts";
import type { PolicyRequest, ToolPolicyEntry } from "./policy.ts";
import { PERSONAL_TOOL_POLICY_CATALOG } from "./policy-catalog.ts";

const ACCOUNT_A = "ca_alpha_github";
const ACCOUNT_B = "ca_beta_github";

/** Small synthetic catalog for rule-level tests. */
const CATALOG: ToolPolicyEntry[] = [
  {
    toolkit: "github",
    tool: "GITHUB_LIST_REPOSITORY_ISSUES",
    version: "v1",
    decision: "read",
    maxOutputBytes: 65536,
    argumentRules: {
      allow: ["owner", "repo", "state", "per_page", "page"],
      caps: { per_page: 30, page: 20 },
    },
  },
  {
    toolkit: "github",
    tool: "GITHUB_CREATE_AN_ISSUE_COMMENT",
    version: "v1",
    decision: "approval",
    approvalAction: "github.issue_comment.create",
    maxOutputBytes: 16384,
    argumentRules: { allow: ["owner", "repo", "issue_number", "body"] },
    redactSummaryFields: ["body"],
  },
  {
    toolkit: "github",
    tool: "GITHUB_DELETE_A_REPOSITORY",
    version: "v1",
    decision: "blocked",
    maxOutputBytes: 1,
  },
];

function readRequest(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    toolkit: "github",
    tool: "GITHUB_LIST_REPOSITORY_ISSUES",
    version: "v1",
    connectedAccountId: ACCOUNT_A,
    args: { owner: "acme", repo: "hermes" },
    ...overrides,
  };
}

function approvalRequest(overrides: Partial<PolicyRequest> = {}): PolicyRequest {
  return {
    toolkit: "github",
    tool: "GITHUB_CREATE_AN_ISSUE_COMMENT",
    version: "v1",
    connectedAccountId: ACCOUNT_A,
    args: { owner: "acme", repo: "hermes", issue_number: 7, body: "LGTM" },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Deny by default
// ---------------------------------------------------------------------------

test("an uncatalogued read runs under a generated policy", () => {
  // Absence is no longer refusal: the owner reaches Composio's whole catalog,
  // and a read verb is safe to run without anyone having reviewed the schema.
  for (const overrides of [
    { toolkit: "gitlab" },
    { tool: "GITHUB_LIST_SOMETHING_ELSE" },
    { version: "v2" },
  ]) {
    const decision = evaluateToolPolicy(CATALOG, readRequest(overrides));
    assert.equal(decision.kind, "allowed");
  }
});

test("an uncatalogued WRITE needs approval — it never runs silently", () => {
  // The load-bearing half of opening the catalog up. An unreviewed tool that
  // is not clearly a read must reach the owner before it touches their account.
  for (const tool of [
    "LINKEDIN_CREATE_POST",
    "SLACK_SEND_MESSAGE",
    "DROPBOX_DELETE_FILE",
    "STRIPE_REFUND_CHARGE",
  ]) {
    const decision = evaluateToolPolicy(CATALOG, readRequest({ tool, args: {} }));
    assert.equal(decision.kind, "approval_required", `${tool} must require approval`);
  }
});

test("an unrecognised verb falls through to approval, not to read", () => {
  // READ_VERBS is an allowlist on purpose: guessing "probably a read" for a
  // verb nobody anticipated is how an unreviewed write happens unwatched.
  const decision = evaluateToolPolicy(CATALOG, readRequest({
    tool: "ACME_FROTZ_THE_WIDGET",
    args: {},
  }));
  assert.equal(decision.kind, "approval_required");
});

test("empty catalog still enforces the generated policy", () => {
  assert.equal(evaluateToolPolicy([], readRequest()).kind, "allowed");
  assert.equal(
    evaluateToolPolicy([], readRequest({ tool: "X_SEND_TWEET", args: {} })).kind,
    "approval_required",
  );
});

test("blocked entries are refused as blocked, not unknown", () => {
  const decision = evaluateToolPolicy(
    CATALOG,
    readRequest({ tool: "GITHUB_DELETE_A_REPOSITORY", args: {} }),
  );
  assert.deepEqual(decision, { kind: "refused", reason: "blocked" });
});

// ---------------------------------------------------------------------------
// Explicit connected account (cross-user confusion guard)
// ---------------------------------------------------------------------------

test("missing, empty, and whitespace connected account are always refused", () => {
  for (const connectedAccountId of [undefined, null, "", "   "]) {
    for (const base of [readRequest, approvalRequest]) {
      const decision = evaluateToolPolicy(CATALOG, base({ connectedAccountId }));
      assert.deepEqual(decision, { kind: "refused", reason: "account_required" });
    }
    // Even for tools the catalog does not know: account comes first.
    const unknown = evaluateToolPolicy(
      CATALOG,
      readRequest({ tool: "NOT_A_TOOL", connectedAccountId }),
    );
    assert.deepEqual(unknown, { kind: "refused", reason: "account_required" });
  }
});

// ---------------------------------------------------------------------------
// Reads: bounded arguments
// ---------------------------------------------------------------------------

test("read decision clamps capped numeric arguments into bounds", () => {
  const decision = evaluateToolPolicy(
    CATALOG,
    readRequest({
      args: { owner: "acme", repo: "hermes", per_page: 500, page: 0 },
    }),
  );
  assert.equal(decision.kind, "allowed");
  if (decision.kind !== "allowed") return;
  assert.equal(decision.risk, "read");
  assert.equal(decision.maxOutputBytes, 65536);
  assert.deepEqual(decision.boundedArgs, {
    owner: "acme",
    repo: "hermes",
    per_page: 30, // 500 clamped to the cap
    page: 1, // 0 clamped up to 1
  });
});

test("arguments outside the allowlist are refused, not silently stripped", () => {
  const decision = evaluateToolPolicy(
    CATALOG,
    readRequest({
      args: { owner: "acme", repo: "hermes", sudo: true },
    }),
  );
  assert.deepEqual(decision, { kind: "refused", reason: "argument_not_allowed" });
});

test("capped arguments must be finite numbers", () => {
  for (const per_page of ["500", Number.NaN, Number.POSITIVE_INFINITY]) {
    const decision = evaluateToolPolicy(
      CATALOG,
      readRequest({ args: { owner: "o", repo: "r", per_page } }),
    );
    assert.deepEqual(decision, {
      kind: "refused",
      reason: "argument_not_allowed",
    });
  }
});

test("auditSummary identifies the tool and never leaks long strings", () => {
  const longQuery = "x".repeat(5000);
  const decision = evaluateToolPolicy(
    CATALOG,
    readRequest({ args: { owner: "acme", repo: "hermes", state: longQuery } }),
  );
  assert.equal(decision.kind, "allowed");
  if (decision.kind !== "allowed") return;
  const summary = decision.auditSummary;
  assert.equal(summary.toolkit, "github");
  assert.equal(summary.tool, "GITHUB_LIST_REPOSITORY_ISSUES");
  assert.equal(summary.version, "v1");
  assert.equal(summary.risk, "read");
  assert.equal(summary.connectedAccountId, ACCOUNT_A);
  const serialized = JSON.stringify(summary);
  assert.ok(!serialized.includes(longQuery), "long value must not appear verbatim");
  const stateSummary = summary.args.state;
  assert.equal(typeof stateSummary, "string");
  assert.ok((stateSummary as string).length < 200, "summary strings are truncated");
});

// ---------------------------------------------------------------------------
// Approval-gated writes
// ---------------------------------------------------------------------------

test("approval decision carries the approval action and output ceiling", () => {
  const decision = evaluateToolPolicy(CATALOG, approvalRequest());
  assert.equal(decision.kind, "approval_required");
  if (decision.kind !== "approval_required") return;
  assert.equal(decision.approvalAction, "github.issue_comment.create");
  assert.equal(decision.maxOutputBytes, 16384);
  assert.match(decision.digestPayload, /^sha256:[0-9a-f]{64}$/);
});

test("digestPayload is deterministic for identical requests", () => {
  const a = evaluateToolPolicy(CATALOG, approvalRequest());
  // Same request with argument keys supplied in a different order.
  const b = evaluateToolPolicy(
    CATALOG,
    approvalRequest({
      args: { body: "LGTM", issue_number: 7, repo: "hermes", owner: "acme" },
    }),
  );
  assert.equal(a.kind, "approval_required");
  assert.equal(b.kind, "approval_required");
  if (a.kind !== "approval_required" || b.kind !== "approval_required") return;
  assert.equal(a.digestPayload, b.digestPayload);
});

test("digestPayload differs across connected accounts (cross-account guard)", () => {
  const a = evaluateToolPolicy(CATALOG, approvalRequest({ connectedAccountId: ACCOUNT_A }));
  const b = evaluateToolPolicy(CATALOG, approvalRequest({ connectedAccountId: ACCOUNT_B }));
  assert.equal(a.kind, "approval_required");
  assert.equal(b.kind, "approval_required");
  if (a.kind !== "approval_required" || b.kind !== "approval_required") return;
  assert.notEqual(a.digestPayload, b.digestPayload);
});

test("digestPayload differs when arguments differ", () => {
  const a = evaluateToolPolicy(CATALOG, approvalRequest());
  const b = evaluateToolPolicy(
    CATALOG,
    approvalRequest({
      args: { owner: "acme", repo: "hermes", issue_number: 7, body: "ship it" },
    }),
  );
  assert.equal(a.kind, "approval_required");
  assert.equal(b.kind, "approval_required");
  if (a.kind !== "approval_required" || b.kind !== "approval_required") return;
  assert.notEqual(a.digestPayload, b.digestPayload);
});

test("approval displaySummary redacts the body and never carries it verbatim", () => {
  const body = "Confidential incident details ".repeat(60); // ~1.8k chars
  const decision = evaluateToolPolicy(CATALOG, approvalRequest({ args: {
    owner: "acme", repo: "hermes", issue_number: 7, body,
  } }));
  assert.equal(decision.kind, "approval_required");
  if (decision.kind !== "approval_required") return;
  const serialized = JSON.stringify(decision.displaySummary);
  assert.ok(!serialized.includes(body));
  assert.ok(!serialized.includes("Confidential incident details"));
  assert.equal(decision.displaySummary.args.body, "[redacted]");
  assert.equal(decision.displaySummary.risk, "approval");
});

test("approval writes still enforce the argument allowlist", () => {
  const decision = evaluateToolPolicy(
    CATALOG,
    approvalRequest({
      args: { owner: "o", repo: "r", issue_number: 1, body: "x", labels: ["a"] },
    }),
  );
  assert.deepEqual(decision, { kind: "refused", reason: "argument_not_allowed" });
});

// ---------------------------------------------------------------------------
// Catalog validation
// ---------------------------------------------------------------------------

function makeReadEntry(i: number): ToolPolicyEntry {
  return {
    toolkit: "github",
    tool: `GITHUB_FAKE_TOOL_${i}`,
    version: "v1",
    decision: "read",
    maxOutputBytes: 1024,
    argumentRules: { allow: [] },
  };
}

test("MAX_PRELOADED_TOOLS is 20 and validateCatalog enforces it", () => {
  assert.equal(MAX_PRELOADED_TOOLS, 20);
  const twenty = Array.from({ length: 20 }, (_, i) => makeReadEntry(i));
  validateCatalog(twenty); // must not throw
  const twentyOne = Array.from({ length: 21 }, (_, i) => makeReadEntry(i));
  assert.throws(() => validateCatalog(twentyOne), /exceeds the cap of 20/);
});

test("the cap binds per toolkit: 21 tools across two toolkits validate", () => {
  const catalog = [
    ...Array.from({ length: 20 }, (_, i) => makeReadEntry(i)),
    { ...makeReadEntry(0), toolkit: "linear", tool: "LINEAR_FAKE_TOOL_0" },
  ];
  validateCatalog(catalog); // must not throw
});

test("blocked entries do not count against the preload cap", () => {
  const catalog = [
    ...Array.from({ length: 20 }, (_, i) => makeReadEntry(i)),
    {
      ...makeReadEntry(99),
      decision: "blocked" as const,
    },
  ];
  validateCatalog(catalog); // must not throw
});

test("duplicate (toolkit, tool, version) keys throw", () => {
  assert.throws(
    () => validateCatalog([makeReadEntry(1), makeReadEntry(1)]),
    /duplicate entry/,
  );
  // Same tool at a different version is not a duplicate.
  validateCatalog([makeReadEntry(1), { ...makeReadEntry(1), version: "v2" }]);
});

test("approval entries without an approvalAction throw", () => {
  assert.throws(
    () =>
      validateCatalog([
        { ...makeReadEntry(1), decision: "approval" as const },
      ]),
    /missing approvalAction/,
  );
});

test("non-positive maxOutputBytes throws", () => {
  assert.throws(
    () => validateCatalog([{ ...makeReadEntry(1), maxOutputBytes: 0 }]),
    /maxOutputBytes/,
  );
});

// ---------------------------------------------------------------------------
// The shipped seed catalog
// ---------------------------------------------------------------------------

test("seed catalog covers the six pilot toolkits within the per-toolkit cap", () => {
  validateCatalog(PERSONAL_TOOL_POLICY_CATALOG); // must not throw
  const toolkits = new Set(PERSONAL_TOOL_POLICY_CATALOG.map((e) => e.toolkit));
  assert.deepEqual(
    [...toolkits].sort(),
    ["github", "gmail", "googlecalendar", "linear", "notion", "slack"],
  );
  // Every approval-gated write names an approval action and every entry is
  // one of the three shipped decisions (nothing lands pre-blocked).
  for (const entry of PERSONAL_TOOL_POLICY_CATALOG) {
    assert.ok(["read", "draft", "approval"].includes(entry.decision), entry.tool);
    if (entry.decision === "approval") {
      assert.ok(entry.approvalAction, entry.tool);
    }
  }
  // The one draft-risk tool is Gmail's draft composer; sends stay
  // approval-gated with bodies redacted from summaries.
  const drafts = PERSONAL_TOOL_POLICY_CATALOG.filter((e) => e.decision === "draft");
  assert.deepEqual(drafts.map((e) => e.tool), ["GMAIL_CREATE_EMAIL_DRAFT"]);
  const send = PERSONAL_TOOL_POLICY_CATALOG.find((e) => e.tool === "GMAIL_SEND_EMAIL");
  assert.equal(send?.decision, "approval");
  assert.deepEqual(send?.redactSummaryFields, ["body"]);
});

test("seed catalog evaluates a real read with clamped pagination", () => {
  const pinnedIssues = PERSONAL_TOOL_POLICY_CATALOG.find(
    (e) => e.tool === "GITHUB_LIST_REPOSITORY_ISSUES",
  );
  const decision = evaluateToolPolicy(PERSONAL_TOOL_POLICY_CATALOG, {
    toolkit: "github",
    tool: "GITHUB_LIST_REPOSITORY_ISSUES",
    version: pinnedIssues?.version ?? "",
    connectedAccountId: ACCOUNT_A,
    args: { owner: "acme", repo: "hermes", per_page: 500 },
  });
  assert.equal(decision.kind, "allowed");
  if (decision.kind !== "allowed") return;
  assert.equal(decision.boundedArgs.per_page, 30);
});

test("seed catalog routes a gmail send through approval with the body redacted", () => {
  const pinnedSend = PERSONAL_TOOL_POLICY_CATALOG.find(
    (e) => e.tool === "GMAIL_SEND_EMAIL",
  );
  const decision = evaluateToolPolicy(PERSONAL_TOOL_POLICY_CATALOG, {
    toolkit: "gmail",
    tool: "GMAIL_SEND_EMAIL",
    version: pinnedSend?.version ?? "",
    connectedAccountId: "ca_some_gmail",
    args: { recipient_email: "a@b.test", subject: "hi", body: "secret text" },
  });
  assert.equal(decision.kind, "approval_required");
  if (decision.kind !== "approval_required") return;
  assert.equal(decision.approvalAction, "gmail.email.send");
  assert.equal(decision.displaySummary.args.body, "[redacted]");
});

test("seed catalog serves an unreviewed toolkit through the generated policy", () => {
  const read = evaluateToolPolicy(PERSONAL_TOOL_POLICY_CATALOG, {
    toolkit: "dropbox",
    tool: "DROPBOX_LIST_FILES",
    version: "v1",
    connectedAccountId: "ca_some_dropbox",
    args: {},
  });
  assert.equal(read.kind, "allowed");

  const write = evaluateToolPolicy(PERSONAL_TOOL_POLICY_CATALOG, {
    toolkit: "dropbox",
    tool: "DROPBOX_DELETE_FILE",
    version: "v1",
    connectedAccountId: "ca_some_dropbox",
    args: {},
  });
  assert.equal(write.kind, "approval_required");
});
