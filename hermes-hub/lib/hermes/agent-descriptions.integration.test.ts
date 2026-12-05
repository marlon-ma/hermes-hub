import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";

const ID = {
  org: "00000000-0000-4000-8000-000000000001",
  owner: "00000000-0000-4000-8000-000000000002",
  other: "00000000-0000-4000-8000-000000000003",
  registrar: "00000000-0000-4000-8000-000000000004",
  manager: "00000000-0000-4000-8000-000000000005",
  viewer: "00000000-0000-4000-8000-000000000006",
  runtime: "11111111-0000-4000-8000-000000000001",
  otherRuntime: "22222222-0000-4000-8000-000000000001",
};
const sqlAt = (name: string) => readFile(new URL(`../../supabase/migrations/${name}`, import.meta.url), "utf8");
const foundation = await sqlAt("20260806023817_agent_hub_foundations.sql");
const registry = await sqlAt("20260806080000_runtime_agent_registrar.sql");
const latestRegistry = await sqlAt("20260825130000_unrestricted_browser_default.sql");
const allowlist = await sqlAt("20260830150000_job_hunt_allowlist.sql");
const validation = await sqlAt("20260806200000_accept_profile_skill_paths.sql");

function functionSql(source: string, name: string) {
  const start = source.indexOf(`create or replace function ${name}(`);
  assert.ok(start >= 0, `Missing original function ${name}`);
  return source.slice(start, source.indexOf("$$;", source.indexOf("as $$", start)) + 3);
}

async function actAs(db: PGlite, userId: string) {
  await db.exec("reset role");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.exec("set role authenticated");
}

async function registerAgent(db: PGlite, slug = "analyst", runtime = ID.runtime, description = "Default description") {
  const manifest = { schema_version: 1, slug, skill_path: `/opt/data/skills/${slug}/SKILL.md`, toolsets: ["browser"], cron: null, allowed_domains: [] };
  return (await db.query<{ result: { agent_id: string; installation_id: string } }>(`select private.register_runtime_agent_definition($1, $2, 'Agent', $3, 'Do the assigned research.', $4, $2) as result`, [runtime, slug, description, manifest])).rows[0].result;
}

async function bootstrap() {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create schema private; create schema extensions;
    create extension pgcrypto with schema extensions;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create table auth.users(id uuid primary key, email text);
    create table public.organizations(id uuid primary key);
    create table public.memberships(organization_id uuid, user_id uuid, role text, status text);
    create function private.is_org_member(target_org uuid) returns boolean language sql stable security definer set search_path = '' as $$
      select exists(select 1 from public.memberships where organization_id = target_org and user_id = auth.uid() and status = 'active')
    $$;
    create function private.is_org_admin(target_org uuid) returns boolean language sql stable security definer set search_path = '' as $$
      select exists(select 1 from public.memberships where organization_id = target_org and user_id = auth.uid() and role = 'admin' and status = 'active')
    $$;
    create table public.runtime_instances(id uuid primary key, organization_id uuid, user_id uuid, workspace_mode text);
    create table public.runtime_agent_registrars(user_id uuid, runtime_id uuid, organization_id uuid, revoked_at timestamptz);
    create function private.runtime_worker_serves_runtime(uuid) returns boolean language sql as $$ select false $$;
    create table public.job_hunt_allowlist(email text primary key);
    grant usage on schema auth, private to authenticated;
  `);
  for (const table of ["agent_definitions", "agent_versions", "agent_installations", "agent_share_grants", "agent_presence_snapshots", "agent_browser_policies"]) {
    const start = foundation.indexOf(`create table public.${table} (`);
    await db.exec(foundation.slice(start, foundation.indexOf("\n);", start) + 3));
  }
  await db.exec("alter table public.agent_installations add column profile text; alter table public.agent_share_grants add column scope text default 'both'");
  for (const [source, name] of [
    [foundation, "private.can_manage_agent_definition"], [foundation, "private.can_view_agent_definition"], [foundation, "private.can_run_agent_definition"],
    [registry, "private.registrar_serves_runtime"], [latestRegistry, "private.register_runtime_agent_definition"], [validation, "private.validate_agent_manifest"],
    [allowlist, "private.caller_email"], [allowlist, "private.job_hunt_enabled"],
  ]) await db.exec(functionSql(source, name));
  await db.exec("grant select, insert, update, delete on all tables in schema public to authenticated");
  for (const name of ["members view authorized agent definitions", "owners update private agent definitions", "owners manage their installations"]) {
    const start = foundation.indexOf(`create policy "${name}"`);
    await db.exec(foundation.slice(start, foundation.indexOf(";", start) + 1));
  }
  await db.exec("alter table public.agent_definitions enable row level security; alter table public.agent_installations enable row level security");
  await db.query("insert into public.organizations values ($1)", [ID.org]);
  for (const id of [ID.owner, ID.other, ID.registrar, ID.manager, ID.viewer]) {
    await db.query("insert into auth.users values ($1, $2)", [id, id === ID.owner ? "user@example.com" : "admin@example.com"]);
    await db.query("insert into public.memberships values ($1, $2, $3, 'active')", [ID.org, id, id === ID.other ? "admin" : "member"]);
  }
  await db.exec("insert into public.job_hunt_allowlist values ('user@example.com')");
  for (const [runtime, user] of [[ID.runtime, ID.owner], [ID.otherRuntime, ID.other]]) {
    await db.query("insert into public.runtime_instances values ($1, $2, $3, 'personal')", [runtime, ID.org, user]);
    await db.query("insert into public.runtime_agent_registrars values ($1, $2, $3, null)", [ID.registrar, runtime, ID.org]);
  }
  await actAs(db, ID.registrar);
  const agent = await registerAgent(db);
  const otherAgent = await registerAgent(db, "writer", ID.otherRuntime);
  const deniedJob = await registerAgent(db, "job-hunt", ID.otherRuntime);
  await db.exec("reset role");
  for (const [user, role] of [[ID.manager, "manager"], [ID.viewer, "viewer"]]) {
    await db.query(`insert into public.agent_share_grants(organization_id, agent_definition_id, granted_by_user_id,
      grantee_type, grantee_label, grantee_user_id, role) values ($1, $2, $3, 'user', 'Shared user', $4, $5)`, [ID.org, agent.agent_id, ID.owner, user, role]);
  }
  await db.exec(await sqlAt("20260909003000_job_hunt_agent_access.sql"));
  return { db, agent, otherAgent, deniedJob };
}

async function migrate(db: PGlite) {
  const migration = await sqlAt("20260909004000_agent_descriptions.sql").catch(() => null);
  assert.ok(migration, "Agent description migration must exist");
  await db.exec("reset role");
  await db.exec(migration);
}

async function sideEffects(db: PGlite, agentId: string) {
  await db.exec("reset role");
  return (await db.query<{ snapshot: unknown }>(`select jsonb_build_object(
    'definition', (select to_jsonb(d) - 'description' - 'description_updated_at' - 'updated_at' from public.agent_definitions d where d.id = $1),
    'versions', (select jsonb_agg(v order by v.id) from public.agent_versions v where v.agent_definition_id = $1),
    'installation', (select jsonb_agg(i order by i.id) from public.agent_installations i where i.agent_definition_id = $1),
    'browser', (select jsonb_agg(p order by p.id) from public.agent_browser_policies p join public.agent_installations i on i.id = p.installation_id where i.agent_definition_id = $1),
    'presence', (select jsonb_agg(p order by p.id) from public.agent_presence_snapshots p where p.agent_definition_id = $1)
  ) as snapshot`, [agentId])).rows[0].snapshot;
}

async function denied(operation: () => Promise<unknown>, code = "42501") {
  await assert.rejects(operation, (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === code);
}

test("owner and manager edit only description metadata; viewer, private-agent admin, and blocked Job Hunt callers cannot", async () => {
  const { db, agent, deniedJob } = await bootstrap();
  try {
    await migrate(db);
    await db.query("update public.agent_installations set status = 'paused' where id = $1", [agent.installation_id]);
    const before = await sideEffects(db, agent.agent_id);
    for (const user of [ID.owner, ID.manager]) {
      await actAs(db, user);
      const result = await db.query<{ result: unknown }>("select public.set_agent_description($1, $2) as result", [agent.agent_id, "  New description  "]);
      assert.deepEqual(result.rows[0].result, { agent_id: agent.agent_id, description: "New description" });
      assert.deepEqual(await sideEffects(db, agent.agent_id), before);
    }
    for (const user of [ID.viewer, ID.other]) {
      await actAs(db, user);
      await denied(() => db.query("select public.set_agent_description($1, 'denied')", [agent.agent_id]));
    }
    await actAs(db, ID.other);
    await denied(() => db.query("select public.set_agent_description($1, 'denied')", [deniedJob.agent_id]));
    await db.exec("reset role; set role anon");
    await denied(() => db.query("select public.set_agent_description($1, 'denied')", [agent.agent_id]));
  } finally { await db.close(); }
});

test("runtime description editing is registrar scoped and never changes agent execution state", async () => {
  const { db, agent, otherAgent, deniedJob } = await bootstrap();
  try {
    await migrate(db);
    await db.query("update public.agent_installations set status = 'archived' where id = $1", [agent.installation_id]);
    const before = await sideEffects(db, agent.agent_id);
    await actAs(db, ID.registrar);
    const result = await db.query<{ result: unknown }>("select public.set_runtime_agent_description($1, $2, 'Chat edited') as result", [ID.runtime, agent.agent_id]);
    assert.deepEqual(result.rows[0].result, { agent_id: agent.agent_id, description: "Chat edited" });
    assert.deepEqual(await sideEffects(db, agent.agent_id), before);
    await actAs(db, ID.registrar);
    await denied(() => db.query("select public.set_runtime_agent_description($1, $2, 'wrong runtime')", [ID.runtime, otherAgent.agent_id]));
    await denied(() => db.query("select public.set_runtime_agent_description($1, $2, 'denied feature')", [ID.otherRuntime, deniedJob.agent_id]));
    await actAs(db, ID.owner);
    await denied(() => db.query("select public.set_runtime_agent_description($1, $2, 'not registrar')", [ID.runtime, agent.agent_id]));
    await db.exec("reset role");
    await db.query("update public.runtime_agent_registrars set revoked_at = now() where runtime_id = $1", [ID.runtime]);
    await actAs(db, ID.registrar);
    await denied(() => db.query("select public.set_runtime_agent_description($1, $2, 'revoked')", [ID.runtime, agent.agent_id]));
  } finally { await db.close(); }
});

test("description validation allows an empty value and 600 Unicode characters; later registration preserves explicit edits", async () => {
  const { db, agent } = await bootstrap();
  try {
    // Reproduce the old overwrite before applying the migration.
    await db.query("update public.agent_definitions set description = 'Custom' where id = $1", [agent.agent_id]);
    await actAs(db, ID.registrar);
    await registerAgent(db);
    await db.exec("reset role");
    assert.equal((await db.query<{ description: string }>("select description from public.agent_definitions where id = $1", [agent.agent_id])).rows[0].description, "Default description");
    await migrate(db);
    for (const description of ["Saved by owner", "", "😀".repeat(600)]) {
      await actAs(db, ID.owner);
      await db.query("select public.set_agent_description($1, $2)", [agent.agent_id, description]);
      await actAs(db, ID.registrar);
      await registerAgent(db, "analyst", ID.runtime, "Registry default again");
      await db.exec("reset role");
      const row = (await db.query<{ description: string; description_updated_at: string | null }>("select description, description_updated_at from public.agent_definitions where id = $1", [agent.agent_id])).rows[0];
      assert.equal(row.description, description);
      assert.ok(row.description_updated_at);
      assert.equal((await db.query<{ count: number }>("select count(*)::int as count from public.agent_versions where agent_definition_id = $1", [agent.agent_id])).rows[0].count, 1);
    }
    await actAs(db, ID.owner);
    for (const description of [null, "x".repeat(601), "😀".repeat(601)]) {
      await denied(() => db.query("select public.set_agent_description($1, $2)", [agent.agent_id, description]), "23514");
    }
    await actAs(db, ID.registrar);
    await denied(() => db.query("select public.set_runtime_agent_description($1, $2, $3)", [ID.runtime, agent.agent_id, "x".repeat(601)]), "23514");
  } finally { await db.close(); }
});
