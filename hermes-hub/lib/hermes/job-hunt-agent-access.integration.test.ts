import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const ID = {
  org: uuid(1), marlon: uuid(2), lm: uuid(3), worker: uuid(4), registrar: uuid(5), outsider: uuid(6),
  marlonRuntime: uuid(11), lmRuntime: uuid(12), companyRuntime: uuid(13), otherRuntime: uuid(14),
  marlonAgent: uuid(21), lmAgent: uuid(22), retiredAgent: uuid(23), renamedAgent: uuid(24),
  ordinaryAgent: uuid(25), companyAgent: uuid(26), ordinaryCompany: uuid(27),
};

const migrationUrl = new URL("../../supabase/migrations/20260909003000_job_hunt_agent_access.sql", import.meta.url);
const foundation = await readFile(new URL("../../supabase/migrations/20260806023817_agent_hub_foundations.sql", import.meta.url), "utf8");
const allowlist = await readFile(new URL("../../supabase/migrations/20260830150000_job_hunt_allowlist.sql", import.meta.url), "utf8");
const registrar = await readFile(new URL("../../supabase/migrations/20260806080000_runtime_agent_registrar.sql", import.meta.url), "utf8");
const routing = await readFile(new URL("../../supabase/migrations/20260805194400_runtime_instances_exact_routing.sql", import.meta.url), "utf8");
const browser = await readFile(new URL("../../supabase/migrations/20260808000005_browser_agent_execution.sql", import.meta.url), "utf8");
const sharing = await readFile(new URL("../../supabase/migrations/20260811230000_agent_share_runtime_scope.sql", import.meta.url), "utf8");

function originalFunction(source: string, name: string) {
  const start = source.indexOf(`create or replace function ${name}(`);
  assert.ok(start >= 0, `Missing original function ${name}`);
  return source.slice(start, source.indexOf("$$;", source.indexOf("as $$", start)) + 3);
}

function originalPolicy(name: string) {
  const start = foundation.indexOf(`create policy "${name}"`);
  assert.ok(start >= 0, `Missing original policy ${name}`);
  return foundation.slice(start, foundation.indexOf(";", start) + 1);
}

async function actAs(db: PGlite, userId: string) {
  await db.exec("reset role");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.exec("set role authenticated");
}

async function bootstrap(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create schema private;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create table auth.users(id uuid primary key, email text);
    create table public.organizations(id uuid primary key);
    create table public.memberships(organization_id uuid, user_id uuid, role text, status text);
    create function private.is_org_member(target_org uuid) returns boolean
      language sql stable security definer set search_path = '' as $$
      select exists(select 1 from public.memberships where organization_id = target_org
        and user_id = auth.uid() and status = 'active')
    $$;
    create function private.is_org_admin(target_org uuid) returns boolean
      language sql stable security definer set search_path = '' as $$
      select exists(select 1 from public.memberships where organization_id = target_org
        and user_id = auth.uid() and role = 'admin' and status = 'active')
    $$;
    create table public.runtime_instances(
      id uuid primary key, organization_id uuid, user_id uuid, workspace_mode text, status text
    );
    create table public.runtime_worker_assignments(runtime_id uuid, worker_user_id uuid, status text);
    create table public.runtime_agent_registrars(
      runtime_id uuid, user_id uuid, organization_id uuid, revoked_at timestamptz
    );
    create table public.job_hunt_allowlist(email text primary key);
    create table public.agent_definitions(
      id uuid primary key, organization_id uuid, owner_user_id uuid, kind text, slug text,
      name text, description text default '', lifecycle_status text, updated_at timestamptz default now()
    );
    create table public.agent_versions(
      id uuid primary key, agent_definition_id uuid, manifest jsonb, created_by_user_id uuid
    );
    create table public.agent_installations(
      id uuid primary key default gen_random_uuid(), organization_id uuid, owner_user_id uuid,
      agent_definition_id uuid, agent_version_id uuid, runtime_id uuid, display_name text,
      status text, profile text, configuration jsonb default '{}', created_at timestamptz default now(),
      updated_at timestamptz default now()
    );
    create table public.agent_share_grants(
      id uuid primary key default gen_random_uuid(), organization_id uuid, agent_definition_id uuid,
      granted_by_user_id uuid, grantee_user_id uuid, grantee_organization_id uuid,
      role text, scope text default 'both', revoked_at timestamptz, expires_at timestamptz
    );
    create table public.agent_browser_policies(
      id uuid primary key default gen_random_uuid(), installation_id uuid, enabled boolean,
      updated_at timestamptz default now()
    );
    create table public.agent_presence_snapshots(
      id uuid primary key default gen_random_uuid(), agent_definition_id uuid, installation_id uuid,
      status text, summary text, updated_at timestamptz default now()
    );
    grant usage on schema auth, private to authenticated;
    grant select, insert, update, delete on all tables in schema public to authenticated;
    alter table public.agent_definitions enable row level security;
    alter table public.agent_versions enable row level security;
    alter table public.agent_installations enable row level security;
    alter table public.agent_share_grants enable row level security;
  `);
  for (const [source, name] of [
    [allowlist, "private.caller_email"], [allowlist, "private.job_hunt_enabled"],
    [foundation, "private.can_view_agent_definition"], [foundation, "private.can_manage_agent_definition"],
    [foundation, "private.can_run_agent_definition"], [registrar, "private.registrar_serves_runtime"],
    [routing, "private.runtime_worker_serves_runtime"],
    [registrar, "private.list_runtime_agent_definitions"], [registrar, "public.list_runtime_agent_definitions"],
    [browser, "private.resolve_runtime_installation"], [sharing, "private.can_view_agent_tasks_for_assignee"],
  ]) await db.exec(originalFunction(source, name));
  for (const name of [
    "members view authorized agent definitions", "owners update private agent definitions",
    "members view authorized agent versions", "owners manage their installations",
    "members view relevant agent shares", "owners create agent shares",
  ]) await db.exec(originalPolicy(name));
  await db.query("insert into public.organizations values ($1)", [ID.org]);
  for (const [id, email] of [
    [ID.marlon, "admin@example.com"], [ID.lm, "USER@EXAMPLE.COM"],
    [ID.worker, "worker@example.com"], [ID.registrar, "registrar@example.com"],
    [ID.outsider, "outsider@example.com"],
  ]) {
    await db.query("insert into auth.users values ($1, $2)", [id, email]);
    await db.query("insert into public.memberships values ($1, $2, $3, 'active')", [ID.org, id, id === ID.marlon ? "admin" : "member"]);
  }
  await db.exec("insert into public.job_hunt_allowlist values ('user@example.com')");
  for (const [id, owner, mode] of [
    [ID.marlonRuntime, ID.marlon, "personal"], [ID.lmRuntime, ID.lm, "personal"],
    [ID.companyRuntime, null, "company"], [ID.otherRuntime, ID.lm, "personal"],
  ]) await db.query("insert into public.runtime_instances values ($1, $2, $3, $4, 'ready')", [id, ID.org, owner, mode]);
  for (const runtime of [ID.marlonRuntime, ID.lmRuntime, ID.companyRuntime]) {
    await db.query("insert into public.runtime_worker_assignments values ($1, $2, 'active')", [runtime, ID.worker]);
    await db.query("insert into public.runtime_agent_registrars values ($1, $2, $3, null)", [runtime, ID.registrar, ID.org]);
  }
  for (const [id, owner, runtime, slug, status, manifest] of [
    [ID.marlonAgent, ID.marlon, ID.marlonRuntime, "job-hunt-a1b2c3d4", "active", {}],
    [ID.lmAgent, ID.lm, ID.lmRuntime, "job-hunt", "active", { slug: "job-hunt" }],
    [ID.retiredAgent, ID.marlon, ID.marlonRuntime, "job-hunt-11111111", "archived", {}],
    [ID.renamedAgent, ID.marlon, ID.marlonRuntime, "renamed-assistant", "active", { slug: "job-hunt" }],
    [ID.ordinaryAgent, ID.marlon, ID.marlonRuntime, "researcher", "active", {}],
    [ID.companyAgent, null, ID.companyRuntime, "job-hunt-22222222", "active", {}],
    [ID.ordinaryCompany, null, ID.companyRuntime, "job-hunt-researcher", "active", {}],
  ] as const) {
    await db.query(`insert into public.agent_definitions(id, organization_id, owner_user_id, kind, slug, name, lifecycle_status)
      values ($1, $2, $3, $4, $5, 'Job Hunt', $6)`,
    [id, ID.org, owner, owner ? "personal_agent" : "company_service", slug, status === "archived" ? "archived" : "published"]);
    await db.query("insert into public.agent_versions values ($1, $1, $2, $3)", [id, manifest, owner]);
    if (owner) {
      await db.query(`insert into public.agent_installations(id, organization_id, owner_user_id, agent_definition_id,
        agent_version_id, runtime_id, display_name, status) values ($1, $2, $3, $1, $1, $4, 'Renamed Agent', $5)`,
      [id, ID.org, owner, runtime, status]);
      await db.query("insert into public.agent_browser_policies(installation_id, enabled) values ($1, true)", [id]);
      await db.query("insert into public.agent_presence_snapshots(agent_definition_id, installation_id, status, summary) values ($1, $1, 'ready', 'Ready')", [id]);
      await db.query("update public.agent_installations set profile = $1 where id = $2", [slug, id]);
    }
  }
  await db.query(`insert into public.agent_share_grants(organization_id, agent_definition_id,
    granted_by_user_id, grantee_user_id, role) values ($1, $2, $3, $4, 'manager')`,
  [ID.org, ID.lmAgent, ID.lm, ID.marlon]);
  await db.query(`insert into public.agent_share_grants(organization_id, agent_definition_id,
    granted_by_user_id, grantee_organization_id, role) values ($1, $2, $3, $1, 'runner')`,
  [ID.org, ID.lmAgent, ID.lm]);
  return db;
}

async function migrate(db: PGlite) {
  await db.exec("reset role");
  await db.exec(await readFile(migrationUrl, "utf8"));
}

async function visibleIds(db: PGlite, table: "agent_definitions" | "agent_installations" | "agent_versions") {
  return (await db.query<{ id: string }>(`select id from public.${table} order by id`)).rows.map((row) => row.id);
}

async function enabledForRuntime(db: PGlite, runtime: string) {
  return (await db.query<{ enabled: boolean }>("select public.runtime_job_hunt_enabled($1) as enabled", [runtime])).rows[0].enabled;
}

async function denied(operation: () => Promise<unknown>) {
  await assert.rejects(operation, (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === "42501");
}

test("migration closes the owned Agents entry and direct installation lookup, including retired and renamed agents", async () => {
  const db = await bootstrap();
  try {
    await actAs(db, ID.marlon);
    assert.ok((await visibleIds(db, "agent_installations")).includes(ID.marlonAgent), "The old owner policy reproduces the reported access.");
    assert.ok((await visibleIds(db, "agent_definitions")).includes(ID.lmAgent), "The old manager share also exposes Job Hunt.");
    assert.equal((await db.query<{ allowed: boolean }>("select private.can_run_agent_definition($1) as allowed", [ID.marlonAgent])).rows[0].allowed, true);
    assert.equal((await db.query<{ allowed: boolean }>("select private.can_view_agent_tasks_for_assignee($1, $2, 'job-hunt') as allowed", [ID.org, ID.lmRuntime])).rows[0].allowed, true);
    await migrate(db);
    await actAs(db, ID.marlon);
    assert.deepEqual(await visibleIds(db, "agent_installations"), [ID.ordinaryAgent]);
    assert.deepEqual(await visibleIds(db, "agent_definitions"), [ID.ordinaryAgent, ID.ordinaryCompany]);
    assert.deepEqual(await visibleIds(db, "agent_versions"), [ID.ordinaryAgent, ID.ordinaryCompany]);
    await db.exec("reset role");
    const cleanup = await db.query<{ id: string; status: string; enabled: boolean }>(`
      select installation.id, installation.status, policy.enabled from public.agent_installations installation
      join public.agent_browser_policies policy on policy.installation_id = installation.id order by installation.id
    `);
    assert.deepEqual(cleanup.rows, [
      { id: ID.marlonAgent, status: "archived", enabled: false },
      { id: ID.lmAgent, status: "active", enabled: true },
      { id: ID.retiredAgent, status: "archived", enabled: false },
      { id: ID.renamedAgent, status: "archived", enabled: false },
      { id: ID.ordinaryAgent, status: "active", enabled: true },
    ]);
    const presence = await db.query<{ status: string }>("select status from public.agent_presence_snapshots where installation_id = $1", [ID.marlonAgent]);
    assert.equal(presence.rows[0].status, "offline");
  } finally { await db.close(); }
});

test("allowlisted account retains its agent and loses access immediately when removed", async () => {
  const db = await bootstrap();
  try {
    await migrate(db);
    await actAs(db, ID.lm);
    assert.deepEqual(await visibleIds(db, "agent_installations"), [ID.lmAgent]);
    assert.ok((await visibleIds(db, "agent_definitions")).includes(ID.lmAgent));
    assert.equal(await enabledForRuntime(db, ID.lmRuntime), true);
    await db.exec("reset role");
    await db.exec("delete from public.job_hunt_allowlist");
    await actAs(db, ID.lm);
    assert.deepEqual(await visibleIds(db, "agent_installations"), []);
    assert.ok(!(await visibleIds(db, "agent_definitions")).includes(ID.lmAgent));
    assert.equal(await enabledForRuntime(db, ID.lmRuntime), false);
    await actAs(db, ID.registrar);
    await denied(() => db.query("select private.resolve_runtime_installation($1, 'job-hunt', null)", [ID.lmRuntime]));
  } finally { await db.close(); }
});

test("admin, manager sharing, and organization sharing cannot grant Job Hunt access", async () => {
  const db = await bootstrap();
  try {
    await migrate(db);
    await actAs(db, ID.marlon);
    for (const id of [ID.marlonAgent, ID.lmAgent, ID.retiredAgent, ID.renamedAgent, ID.companyAgent]) {
      const result = await db.query<{ view: boolean; manage: boolean; run: boolean }>(`select
        private.can_view_agent_definition($1) as view, private.can_manage_agent_definition($1) as manage,
        private.can_run_agent_definition($1) as run`, [id]);
      assert.deepEqual(result.rows[0], { view: false, manage: false, run: false });
    }
    assert.equal((await db.query<{ allowed: boolean }>("select private.can_view_agent_tasks_for_assignee($1, $2, 'job-hunt') as allowed", [ID.org, ID.lmRuntime])).rows[0].allowed, false);
    await denied(() => db.query(`insert into public.agent_share_grants(organization_id, agent_definition_id,
      granted_by_user_id, grantee_user_id, role) values ($1, $2, $3, $4, 'manager')`,
    [ID.org, ID.marlonAgent, ID.marlon, ID.outsider]));
  } finally { await db.close(); }
});

test("runtime provisioning gate requires an allowed personal owner and an authorized caller", async () => {
  const db = await bootstrap();
  try {
    await migrate(db);
    for (const user of [ID.lm, ID.worker, ID.registrar]) {
      await actAs(db, user);
      assert.equal(await enabledForRuntime(db, ID.lmRuntime), true);
      assert.equal(await enabledForRuntime(db, ID.marlonRuntime), false);
      assert.equal(await enabledForRuntime(db, ID.companyRuntime), false);
    }
    for (const user of [ID.marlon, ID.outsider]) {
      await actAs(db, user);
      assert.equal(await enabledForRuntime(db, ID.lmRuntime), false);
    }
    for (const user of [ID.worker, ID.registrar]) {
      await actAs(db, user);
      assert.equal(await enabledForRuntime(db, ID.otherRuntime), false);
    }
    await db.exec("reset role; set role anon");
    await denied(() => enabledForRuntime(db, ID.lmRuntime));
  } finally { await db.close(); }
});

test("registrar writes cannot recreate or reactivate a denied installation", async () => {
  const db = await bootstrap();
  try {
    await migrate(db);
    // The real registrar RPC is SECURITY DEFINER: table owner writes bypass RLS.
    // Execute at the same privilege level to prove the trigger closes that path.
    await denied(() => db.query("update public.agent_installations set status = 'active' where id = $1", [ID.marlonAgent]));
    await denied(() => db.query(`insert into public.agent_installations(organization_id, owner_user_id,
      agent_definition_id, agent_version_id, runtime_id, display_name, status)
      values ($1, $2, $3, $3, $4, 'Job Hunt', 'active')`, [ID.org, ID.marlon, ID.marlonAgent, ID.marlonRuntime]));
    await denied(() => db.query(`insert into public.agent_installations(organization_id, owner_user_id,
      agent_definition_id, agent_version_id, runtime_id, display_name, status)
      values ($1, $2, $3, $3, $4, 'Job Hunt', 'active')`, [ID.org, ID.marlon, ID.lmAgent, ID.lmRuntime]));
    await denied(() => db.query(`insert into public.agent_installations(organization_id, owner_user_id,
      agent_definition_id, agent_version_id, runtime_id, display_name, status)
      values ($1, $2, $3, $3, $4, 'Job Hunt', 'active')`, [ID.org, ID.lm, ID.lmAgent, ID.marlonRuntime]));
    await db.query("update public.agent_installations set status = 'active' where id = $1", [ID.lmAgent]);
    await db.query("update public.agent_installations set status = 'paused' where id = $1", [ID.ordinaryAgent]);
    await actAs(db, ID.registrar);
    const listed = await db.query<{ agents: { agent_id: string }[] }>("select public.list_runtime_agent_definitions($1) as agents", [ID.marlonRuntime]);
    assert.deepEqual(listed.rows[0].agents.map((agent) => agent.agent_id), [ID.ordinaryAgent]);
    const permitted = await db.query<{ agents: { agent_id: string }[] }>("select public.list_runtime_agent_definitions($1) as agents", [ID.lmRuntime]);
    assert.deepEqual(permitted.rows[0].agents.map((agent) => agent.agent_id), [ID.lmAgent]);
    await denied(() => db.query("select private.resolve_runtime_installation($1, null, $2)", [ID.marlonRuntime, ID.marlonAgent]));
    await denied(() => db.query("select private.resolve_runtime_installation($1, 'job-hunt-a1b2c3d4', null)", [ID.marlonRuntime]));
    for (const [runtime, slug, expected] of [[ID.lmRuntime, "job-hunt", ID.lmAgent], [ID.marlonRuntime, "researcher", ID.ordinaryAgent]]) {
      const resolved = await db.query<{ id: string }>("select (private.resolve_runtime_installation($1, $2, null)).id as id", [runtime, slug]);
      assert.equal(resolved.rows[0].id, expected);
    }
    await db.exec("reset role");
    await db.query("update public.agent_installations set status = 'paused' where id = $1", [ID.lmAgent]);
    await actAs(db, ID.registrar);
    await denied(() => db.query("select private.resolve_runtime_installation($1, 'job-hunt', null)", [ID.lmRuntime]));
  } finally { await db.close(); }
});
