import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// The contract under test is the migration file itself: Task 3 of the Composio
// plan requires that the control-plane schema stays non-secret, RLS-protected,
// and browser-read-only. These assertions are string-level on purpose — they
// run without a database and fail loudly if a later edit (to a NEW migration
// that recreates these tables, or a botched merge of this one) weakens the
// posture recorded here.

const MIGRATION = "20260824120000_personal_composio_control_plane.sql";
const migrationPath = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "supabase",
  "migrations",
  MIGRATION,
);
const sql = readFileSync(migrationPath, "utf8");
// Normalized copy for case-insensitive whitespace-tolerant matching.
const flat = sql.toLowerCase().replace(/\s+/g, " ");

const TABLES = [
  "personal_composio_accounts",
  "personal_composio_sessions",
  "personal_tool_policies",
  "personal_composio_triggers",
  "personal_tool_audit",
] as const;

/** The body of `create table public.<name> (...)` up to its closing `);`. */
function createTableBlock(table: string): string {
  const match = sql.match(
    new RegExp(`create table public\\.${table} \\(([\\s\\S]*?)\\n\\);`, "i"),
  );
  assert.ok(match, `migration must CREATE TABLE public.${table}`);
  return match[1];
}

/** Every `create policy ... on public.<name> ...;` statement for a table. */
function policiesFor(table: string): string[] {
  return [
    ...flat.matchAll(
      new RegExp(`create policy "[^"]+" on public\\.${table} [^;]+;`, "g"),
    ),
  ].map((m) => m[0]);
}

test("all five control-plane tables are created", () => {
  for (const table of TABLES) {
    createTableBlock(table); // asserts existence
  }
});

test("no secret-bearing columns exist anywhere in the migration", () => {
  // Provider credentials must never gain a column, even under a new name that
  // includes these fragments (e.g. "provider_access_token text").
  assert.doesNotMatch(sql, /access_token/i);
  assert.doesNotMatch(sql, /refresh_token/i);
  // No column may be declared whose name is or ends in a bare secret word.
  // Column declarations start a line in the table blocks: `<name> <type>...`.
  for (const table of TABLES) {
    const block = createTableBlock(table);
    assert.doesNotMatch(
      block,
      /^\s*(?:\w*_)?(token|secret|password|credential|api_key)\s/im,
      `${table} must not declare a secret-bearing column`,
    );
  }
});

test("sessions table stores only ciphertext, never a plaintext session handle", () => {
  const block = createTableBlock("personal_composio_sessions");
  assert.match(block, /session_id_ciphertext\s+text\s+not\s+null/i);
  // The only session_* column is the ciphertext one: no session_id, no
  // session_url, no session_uri, nothing plaintext.
  const sessionColumns = [...block.matchAll(/^\s*(session\w*)\s/gim)].map(
    (m) => m[1].toLowerCase(),
  );
  assert.deepEqual(sessionColumns, ["session_id_ciphertext"]);
});

test("every table enables row level security", () => {
  for (const table of TABLES) {
    assert.ok(
      flat.includes(`alter table public.${table} enable row level security;`),
      `${table} must ENABLE ROW LEVEL SECURITY`,
    );
  }
});

test("accounts, triggers, and audit expose owner-only SELECT via auth.uid()", () => {
  for (const table of [
    "personal_composio_accounts",
    "personal_composio_triggers",
    "personal_tool_audit",
  ]) {
    const policies = policiesFor(table);
    assert.ok(policies.length >= 1, `${table} must have at least one policy`);
    const selects = policies.filter((p) => p.includes("for select"));
    assert.ok(selects.length >= 1, `${table} must have a SELECT policy`);
    for (const policy of selects) {
      assert.ok(
        policy.includes("auth.uid()"),
        `${table} SELECT policy must scope by auth.uid(): ${policy}`,
      );
      assert.ok(
        policy.includes("user_id = (select auth.uid())"),
        `${table} SELECT policy must compare user_id to auth.uid(): ${policy}`,
      );
    }
    // Owner access is read-only: no policy may open insert/update/delete/all.
    for (const policy of policies) {
      assert.doesNotMatch(
        policy,
        /for (insert|update|delete|all)/,
        `${table} must not have a mutation policy: ${policy}`,
      );
    }
  }
});

test("sessions table has zero policies (service-role only)", () => {
  assert.equal(policiesFor("personal_composio_sessions").length, 0);
});

test("policy registry is readable by authenticated, and read-only", () => {
  const policies = policiesFor("personal_tool_policies");
  const selects = policies.filter((p) => p.includes("for select"));
  assert.ok(selects.length >= 1, "personal_tool_policies must have a SELECT policy");
  for (const policy of policies) {
    assert.doesNotMatch(policy, /for (insert|update|delete|all)/);
  }
});

test("no INSERT/UPDATE/DELETE (or ALL) grant reaches authenticated or anon", () => {
  // The whole migration touches only the five control-plane tables, so a
  // file-wide sweep is exact: any table grant beyond SELECT to a browser role
  // is a contract violation. Line-anchored so prose in SQL comments that
  // happens to contain the word "grant" is not swept up.
  const grants = [...sql.matchAll(/^grant [^;]+;/gim)].map((m) =>
    m[0].toLowerCase().replace(/\s+/g, " "),
  );
  for (const grant of grants) {
    if (!grant.includes("on public.personal_")) continue; // function grants etc.
    assert.doesNotMatch(
      grant,
      /\b(insert|update|delete|truncate|references|trigger)\b/,
      `browser-facing table grant must be SELECT-only: ${grant}`,
    );
    assert.match(grant, /^grant select on public\.personal_\w+ to authenticated;$/);
    assert.ok(!grant.includes("to anon"), `no table grant may reach anon: ${grant}`);
  }
  // And the sessions table gets no grant at all.
  assert.ok(
    !grants.some((g) => g.includes("on public.personal_composio_sessions")),
    "personal_composio_sessions must have no grants to browser roles",
  );
  // Default privileges are explicitly stripped on every table.
  for (const table of TABLES) {
    assert.ok(
      flat.includes(`revoke all on public.${table} from public, anon, authenticated;`),
      `${table} must revoke default privileges from public/anon/authenticated`,
    );
  }
});

test("status and decision domains are constrained", () => {
  const accounts = createTableBlock("personal_composio_accounts").toLowerCase();
  assert.match(
    accounts.replace(/\s+/g, " "),
    /status text not null default 'active' check \(status in \('active', 'disabled', 'revoked', 'error'\)\)/,
  );
  const policies = createTableBlock("personal_tool_policies").toLowerCase();
  assert.match(
    policies.replace(/\s+/g, " "),
    /decision text not null check \(decision in \('read', 'draft', 'approval', 'blocked'\)\)/,
  );
});

test("uniqueness contracts are present", () => {
  const accounts = createTableBlock("personal_composio_accounts");
  assert.match(accounts, /unique \(user_id, connected_account_id\)/i);
  const policies = createTableBlock("personal_tool_policies");
  assert.match(policies, /unique \(toolkit_slug, tool_slug, tool_version\)/i);
  const triggers = createTableBlock("personal_composio_triggers");
  assert.match(triggers, /unique \(user_id, connected_account_id, trigger_slug\)/i);
});

test("audit table has no raw-arguments column, only digest + redacted summary", () => {
  const block = createTableBlock("personal_tool_audit");
  assert.doesNotMatch(block, /^\s*(arguments|args|payload|request_body|response_body|raw_\w+)\s/im);
  assert.match(block, /request_digest\s+text\s+not\s+null/i);
  assert.match(block, /summary\s+jsonb\s+not\s+null/i);
  assert.match(block, /response_bytes\s+integer/i);
  assert.match(block, /latency_ms\s+integer/i);
  assert.match(block, /composio_log_id\s+text/i);
  assert.match(block, /policy_decision\s+text\s+not\s+null/i);
  assert.match(block, /approval_id\s+uuid/i);
  assert.match(block, /outcome\s+text\s+not\s+null/i);
});

test("prohibition comments are recorded on the sensitive surfaces", () => {
  assert.match(flat, /comment on table public\.personal_tool_audit is '[^']*prohibited/);
  assert.match(
    flat,
    /comment on column public\.personal_composio_sessions\.session_id_ciphertext is '[^']*never a plaintext session url/,
  );
  assert.match(
    flat,
    /comment on column public\.personal_composio_triggers\.config is '[^']*never event bodies/,
  );
});
