import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const runtime = "10000000-0000-4000-8000-000000000001";
const otherRuntime = "10000000-0000-4000-8000-000000000002";
const unownedRuntime = "10000000-0000-4000-8000-000000000003";
const owner = "20000000-0000-4000-8000-000000000001";
const stranger = "20000000-0000-4000-8000-000000000002";
const organization = "30000000-0000-4000-8000-000000000001";
const migrationRoot = new URL("../../supabase/migrations/", import.meta.url);
const catalog = JSON.parse(await readFile(new URL("../composio/policy-catalog.json", import.meta.url), "utf8")) as { entries: { toolkit: string; tool: string; version: string; decision: string; approvalAction?: string }[] };
const approvedTools = catalog.entries.filter((entry) => entry.decision === "approval");

test("actual approval registration SQL matches the gateway and enforces owner/expiry boundaries", async (t) => {
  const db = new PGlite();
  await db.exec(`
    create role authenticated; create role anon;
    create schema auth; create schema private;
    create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('test.user', true), '')::uuid $$;
    create function private.runtime_worker_serves_runtime(target uuid) returns boolean language sql as $$ select coalesce(current_setting('test.runtime', true) = target::text, false) $$;
    grant usage on schema auth, private to authenticated;
    create table public.runtime_instances (id uuid primary key, organization_id uuid, user_id uuid);
    create table public.approvals (id uuid primary key default gen_random_uuid(), organization_id uuid, user_id uuid,
      action text, payload_digest text, payload_summary jsonb, status text, expires_at timestamptz, resolved_at timestamptz, created_at timestamptz default now());
    create table public.audit_events (id uuid default gen_random_uuid(), organization_id uuid, subject_user_id uuid,
      actor_type text, actor_id text, event_type text, object_type text, object_id text, metadata jsonb);
    alter table public.approvals enable row level security;
    insert into public.runtime_instances values ('${runtime}', '${organization}', '${owner}');
    insert into public.runtime_instances values ('${otherRuntime}', '${organization}', '${stranger}'), ('${unownedRuntime}', '${organization}', null);
  `);
  const initial = await readFile(new URL("20260805171608_initial_hermes_hub_schema.sql", migrationRoot), "utf8");
  await db.exec(initial.slice(initial.indexOf('create policy "users view their approvals"'), initial.indexOf('create policy "users view their audit events"')));
  await db.exec("grant select on public.approvals to authenticated; grant update (status, resolved_at) on public.approvals to authenticated;");
  for (const filename of ["20260807021740_runtime_approval_registration.sql", "20260807147100_personal_action_approvals_delta.sql"]) {
    await db.exec(await readFile(new URL(filename, migrationRoot), "utf8"));
  }
  await db.exec(await readFile(new URL("20260907010000_composio_approval_registration.sql", migrationRoot), "utf8"));

  await db.exec(await readFile(new URL("20260920010000_email_approval_edits.sql", migrationRoot), "utf8"));

  async function identity(user = owner, serving = runtime) {
    await db.exec("reset role");
    await db.query("select set_config('test.user', $1, false), set_config('test.runtime', $2, false)", [user, serving]);
    await db.exec("set role authenticated");
  }
  const entry = approvedTools[0];
  const summary = (tool = entry) => ({ toolkit: tool.toolkit, tool: tool.tool, version: tool.version, connected_account_id: "ca_owner", arguments: { subject: "Preview", body: "[redacted]" } });
  async function register(action: string | null = entry.approvalAction!, details: unknown = summary(), options: { ref?: string; digest?: string; expires?: string; runtime?: string } = {}) {
    const result = await db.query<{ id: string }>("select public.register_runtime_approval($1::uuid,$2,$3,$4,$5::jsonb,$6::timestamptz) as id", [
      options.runtime ?? runtime, options.ref ?? randomUUID(), action, options.digest ?? "a".repeat(64), JSON.stringify(details), options.expires ?? new Date(Date.now() + 20 * 60_000).toISOString(),
    ]);
    return result.rows[0].id;
  }
  async function failure(operation: () => Promise<unknown>, code: string) {
    await assert.rejects(operation(), (error: unknown) => (error as { code?: string }).code === code);
  }
  try {
    await t.test("all reviewed catalog actions register real pending cards with owner, preview, digest, and audit", async () => {
      await identity();
      for (const tool of approvedTools) {
        const id = await register(tool.approvalAction!, summary(tool));
        const row = (await db.query<{ user_id: string; organization_id: string; status: string; payload_summary: unknown }>("select * from public.approvals where id=$1", [id])).rows[0];
        assert.equal(row.user_id, owner); assert.equal(row.organization_id, organization); assert.equal(row.status, "pending");
        assert.deepEqual(row.payload_summary, summary(tool));
      }
      await db.exec("reset role");
      assert.equal((await db.query<{ count: number }>("select count(*)::integer as count from audit_events")).rows[0].count, approvedTools.length);
    });
    await t.test("canonical dynamic gateway action is bound to the exact preview tuple", async () => {
      await identity();
      const dynamic = { toolkit: "asana", tool: "ASANA_CREATE_TASK", version: "20260901_00", connected_account_id: "ca_owner", arguments: {} };
      assert.ok(await register("composio.asana.asana_create_task", dynamic));
      await failure(() => register("composio.gmail.gmail_send_email", dynamic), "23514");
      await failure(() => register(entry.approvalAction!, { ...summary(), tool: "GITHUB_DELETE_A_REPOSITORY" }), "23514");
      await failure(() => register(entry.approvalAction!, { ...summary(), version: "unreviewed" }), "23514");
      await failure(() => register("composio.anything", {}), "23514");
      await failure(() => register("system.run", {}), "23514");
      await failure(() => register(null, {}), "23514");
    });
    await t.test("malformed or oversized previews and digests are refused", async () => {
      await identity();
      for (const details of [[], { ...summary(), arguments: [] }, { ...summary(), arguments: { count: 42 } }, { ...summary(), body: "private" }, { ...summary(), arguments: { huge: "x".repeat(5000) } }, { ...summary(), connected_account_id: "" }, { ...summary(), arguments: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`field${i}`, "字".repeat(150)])) }]) {
        await failure(() => register(entry.approvalAction!, details), "23514");
      }
      await failure(() => register(entry.approvalAction!, summary(), { digest: "bad" }), "23514");
    });
    await t.test("only the serving worker registers; strangers cannot resolve or read another owner's record", async () => {
      await identity(owner, "");
      await failure(() => register(), "42501");
      await identity(stranger, otherRuntime);
      await failure(() => register(), "42501");
      await identity(owner, unownedRuntime);
      await failure(() => register(entry.approvalAction!, summary(), { runtime: unownedRuntime }), "55000");
      await identity();
      const id = await register();
      await identity(stranger, "");
      assert.equal((await db.query("select id from approvals where id=$1", [id])).rows.length, 0);
      assert.equal((await db.query("update approvals set status='approved', resolved_at=now() where id=$1 returning id", [id])).rows.length, 0);
      await db.exec("reset role; set role anon");
      await failure(() => register(), "42501");
    });
    await t.test("owner resolution is single-transition, time-bound, and cannot mutate the approved payload", async () => {
      await identity();
      const id = await register();
      await identity(owner, "");
      await failure(() => db.query("update approvals set payload_digest=$1 where id=$2", ["b".repeat(64), id]), "42501");
      assert.equal((await db.query("update approvals set status='approved',resolved_at=now() where id=$1 returning id", [id])).rows.length, 1);
      assert.equal((await db.query("update approvals set status='denied' where id=$1 returning id", [id])).rows.length, 0);
      await identity();
      const expired = await register(entry.approvalAction!, summary(), { expires: new Date(Date.now() - 1000).toISOString() });
      await identity(owner, "");
      assert.equal((await db.query("update approvals set status='approved',resolved_at=now() where id=$1 returning id", [expired])).rows.length, 0);
    });
    await t.test("same-proposal retries are idempotent and cannot change what is authorized; distinct proposals stay resolvable", async () => {
      await identity();
      const ref = randomUUID();
      const id = await register(entry.approvalAction!, summary(), { ref });
      assert.equal(await register(entry.approvalAction!, summary(), { ref }), id);
      await failure(() => register(entry.approvalAction!, summary(), { ref, digest: "b".repeat(64) }), "23514");
      await failure(() => register(entry.approvalAction!, { ...summary(), arguments: { subject: "Changed" } }, { ref }), "23514");
      await failure(() => register("composio.github.github_create_an_issue_comment", summary(), { ref }), "23514");
      const nextRef = randomUUID();
      const next = await register(entry.approvalAction!, summary(), { ref: nextRef });
      assert.notEqual(next, id);
      assert.equal((await db.query<{ proposal_ref: string }>("select proposal_ref from approvals where id=$1", [next])).rows[0].proposal_ref, nextRef);
    });
    await t.test("overlapping retries share one immutable row and emit one audit event", async () => {
      await identity();
      const ref = randomUUID();
      const ids = await Promise.all(Array.from({ length: 8 }, () => register(entry.approvalAction!, summary(), { ref })));
      assert.equal(new Set(ids).size, 1);
      await db.exec("reset role");
      assert.equal((await db.query<{ count: number }>("select count(*)::integer as count from audit_events where object_id=$1", [ids[0]])).rows[0].count, 1);
    });
    await t.test("expired or resolved same-reference retries never restart authorization", async () => {
      await identity();
      const ref = randomUUID();
      const expired = await register(entry.approvalAction!, summary(), { ref, expires: new Date(Date.now() - 1000).toISOString() });
      assert.equal(await register(entry.approvalAction!, summary(), { ref }), expired);
      assert.equal((await db.query<{ expired: boolean }>("select expires_at <= now() as expired from approvals where id=$1", [expired])).rows[0].expired, true);
      const next = await register();
      assert.notEqual(next, expired);
      const resolvedRef = randomUUID();
      const resolved = await register(entry.approvalAction!, summary(), { ref: resolvedRef });
      await identity(owner, "");
      await db.query("update approvals set status='denied',resolved_at=now() where id=$1", [resolved]);
      await identity();
      assert.equal(await register(entry.approvalAction!, summary(), { ref: resolvedRef }), resolved);
      assert.equal((await db.query<{ status: string }>("select status from approvals where id=$1", [resolved])).rows[0].status, "denied");
    });
    await t.test("owner email edits resolve atomically, validate fields and stay immutable", async () => {
      await identity();
      const gmail = approvedTools.find(tool => tool.tool === "GMAIL_SEND_EMAIL")!;
      const id = await register(gmail.approvalAction!, summary(gmail));
      const edit = { to: ["new@example.test"], cc: [], bcc: [], subject: "Edited", body: "Exact replacement" };
      await identity(stranger, "");
      assert.equal((await db.query("update approvals set status='approved',email_edit=$1 where id=$2 returning id", [edit, id])).rows.length, 0);
      await identity(owner, "");
      await failure(() => db.query("update approvals set status='approved',email_edit=$1 where id=$2", [{ ...edit, to: [] }, id]), "23514");
      assert.equal((await db.query("update approvals set status='approved',email_edit=$1 where id=$2 returning id", [edit, id])).rows.length, 1);
      assert.equal((await db.query("update approvals set email_edit=$1 where id=$2 returning id", [{ ...edit, body: "Changed later" }, id])).rows.length, 0);
      assert.deepEqual((await db.query<{ email_edit: unknown }>("select email_edit from approvals where id=$1", [id])).rows[0].email_edit, edit);
    });
    await t.test("legacy Google approval actions keep working", async () => {
      await identity();
      for (const action of ["gmail.send", "calendar.create", "calendar.update"]) assert.ok(await register(action, { subject: "Preview" }));
    });
  } finally { await db.close(); }
});
