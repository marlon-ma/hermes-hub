import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ids = { org: uuid(1), otherOrg: uuid(2), owner: uuid(3), otherOwner: uuid(4), operator: uuid(5), registrar: uuid(6), worker: uuid(7), outsider: uuid(8), viewer: uuid(9), runtime: uuid(11), otherRuntime: uuid(12), company: uuid(13), invalidPersonal: uuid(14) };
const migrations = new URL("../../supabase/migrations/", import.meta.url);
const original = await readFile(new URL("20260806193000_runtime_agent_routines.sql", migrations), "utf8");
const proposed = await readFile(new URL("20260909005000_routine_descriptions.sql", migrations), "utf8");
const ownerlessMigration = await readFile(new URL("20260807240000_ownerless_runtime_sync_noop.sql", migrations), "utf8");
const syncStart = ownerlessMigration.indexOf("create or replace function public.sync_runtime_agent_routines(");
const latestSync = ownerlessMigration.slice(syncStart, ownerlessMigration.indexOf("$function$;", syncStart) + "$function$;".length);
const companySupport = await readFile(new URL("20260909006000_company_routine_descriptions.sql", migrations), "utf8");

async function actAs(db: PGlite, userId: string) {
  await db.exec("reset role");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
  await db.exec("set role authenticated");
}

async function bootstrap(withCompanySupport = true) {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create schema private;
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create table auth.users(id uuid primary key);
    create table public.organizations(id uuid primary key);
    create table public.memberships(organization_id uuid, user_id uuid, status text);
    create table public.organization_capability_grants(organization_id uuid, user_id uuid, capability text);
    create table public.runtime_instances(id uuid primary key, organization_id uuid, user_id uuid, workspace_mode text, status text default 'ready');
    create table public.runtime_workspace_access(runtime_id uuid, organization_id uuid, user_id uuid, workspace_mode text, enabled boolean default true);
    create table public.runtime_agent_registrars(runtime_id uuid, organization_id uuid, user_id uuid, revoked_at timestamptz);
    create table public.runtime_worker_assignments(runtime_id uuid, worker_user_id uuid);
    create function private.is_org_member(target_org uuid) returns boolean language sql stable security definer set search_path = '' as $$
      select exists(select 1 from public.memberships where organization_id=target_org and user_id=auth.uid() and status='active') $$;
    create function private.runtime_worker_serves_runtime(target_runtime_id uuid) returns boolean language sql stable security definer set search_path = '' as $$
      select exists(select 1 from public.runtime_worker_assignments where runtime_id=target_runtime_id and worker_user_id=auth.uid()) $$;
    grant usage on schema auth, private to authenticated;
  `);
  for (const [file, functionName] of [
    ["20260806080000_runtime_agent_registrar.sql", "private.registrar_serves_runtime"],
    ["20260806024713_company_brain_control_plane.sql", "private.can_manage_company_brain"],
    ["20260805225051_organization_owned_company_runtime.sql", "private.can_access_runtime"],
  ]) {
    const source = await readFile(new URL(file, migrations), "utf8");
    const start = source.indexOf(`create or replace function ${functionName}(`);
    assert.ok(start >= 0);
    await db.exec(source.slice(start, source.indexOf("$$;", start) + 3));
  }
  await db.exec(original);
  await db.exec(latestSync);
  await db.exec(proposed);
  if (withCompanySupport) await db.exec(companySupport);
  await db.query("insert into public.organizations values ($1), ($2)", [ids.org, ids.otherOrg]);
  for (const id of [ids.owner, ids.otherOwner, ids.operator, ids.registrar, ids.worker, ids.outsider, ids.viewer]) {
    await db.query("insert into auth.users values ($1)", [id]);
    await db.query("insert into public.memberships values ($1, $2, 'active')", [id === ids.otherOwner ? ids.otherOrg : ids.org, id]);
  }
  await db.query("insert into public.organization_capability_grants values ($1, $2, 'company_brain_operator')", [ids.org, ids.operator]);
  for (const [runtime, owner, org, mode] of [[ids.runtime, ids.owner, ids.org, "personal"], [ids.otherRuntime, ids.otherOwner, ids.otherOrg, "personal"], [ids.company, null, ids.org, "company"]]) {
    await db.query("insert into public.runtime_instances(id, organization_id, user_id, workspace_mode) values ($1, $2, $3, $4)", [runtime, org, owner, mode]);
    await db.query("insert into public.runtime_worker_assignments values ($1, $2)", [runtime, ids.worker]);
    for (const user of owner ? [owner] : [ids.owner, ids.operator, ids.viewer]) {
      await db.query("insert into public.runtime_workspace_access(runtime_id, organization_id, user_id, workspace_mode) values ($1, $2, $3, $4)", [runtime, org, user, mode]);
    }
    await actAs(db, ids.worker);
    await db.query("select public.sync_runtime_agent_routines($1, $2)", [runtime, [{ routine_id: "digest", name: "Daily digest", schedule_display: "0 9 * * *", delivery_target: "slack" }]]);
    await db.exec("reset role");
  }
  await db.query("insert into public.runtime_agent_registrars values ($1, $2, $3, null)", [ids.runtime, ids.org, ids.registrar]);
  return db;
}

test("the previously deployed sync silently skips the real ownerless company runtime", async () => {
  const db = await bootstrap(false);
  try {
    await actAs(db, ids.operator);
    assert.deepEqual(await list(db, ids.company), []);
    await assert.rejects(setDescription(db, ids.company, "Cannot save before the follow-up"), (error: unknown) => (error as { code?: string }).code === "P0002");
  } finally { await db.close(); }
});

async function setDescription(db: PGlite, runtime: string, description: unknown, routine = "digest") {
  const result = await db.query<{ saved: { routine_id: string; description: string; name: string } }>("select public.set_runtime_routine_description($1, $2, $3) as saved", [runtime, routine, description]);
  return result.rows[0].saved;
}

async function list(db: PGlite, runtime: string) {
  return (await db.query<{ routines: Array<{ routine_id: string; description: string }> }>("select public.list_runtime_routines($1) as routines", [runtime])).rows[0].routines;
}

function denied(operation: () => Promise<unknown>) {
  return assert.rejects(operation, (error: unknown) => (error as { code?: string }).code === "42501");
}

test("routine description RPCs preserve scheduler metadata, enforce runtime ownership, and survive real snapshot sync", async (t) => {
  const db = await bootstrap();
  try {
    await t.test("migration exposes an independent metadata column", async () => {
      const result = await db.query("select column_name from information_schema.columns where table_name='runtime_agent_routines' and column_name='description'");
      assert.equal(result.rows.length, 1);
    });
    await t.test("owner can save and clear text without touching schedule fields", async () => {
      await actAs(db, ids.owner);
      assert.deepEqual(await setDescription(db, ids.runtime, "Curated research for the team."), { routine_id: "digest", name: "Daily digest", description: "Curated research for the team." });
      assert.equal((await list(db, ids.runtime))[0].description, "Curated research for the team.");
      const row = (await db.query<{ schedule_display: string; name: string; enabled: boolean; delivery_target: string }>("select schedule_display, name, enabled, delivery_target from public.runtime_agent_routines where runtime_id=$1", [ids.runtime])).rows[0];
      assert.deepEqual(row, { schedule_display: "0 9 * * *", name: "Daily digest", enabled: true, delivery_target: "slack" });
      assert.equal((await setDescription(db, ids.runtime, "")).description, "");
      await assert.rejects(setDescription(db, ids.runtime, "x".repeat(601)), (error: unknown) => (error as { code?: string }).code === "22023");
      await assert.rejects(setDescription(db, ids.runtime, null), (error: unknown) => (error as { code?: string }).code === "22023");
      assert.equal((await setDescription(db, ids.runtime, "字".repeat(600))).description.length, 600);
      await assert.rejects(setDescription(db, ids.runtime, "none", "missing"), (error: unknown) => (error as { code?: string }).code === "P0002");
    });
    await t.test("outsiders and broad worker credentials cannot list or edit descriptions", async () => {
      for (const user of [ids.outsider, ids.otherOwner, ids.worker]) {
        await actAs(db, user);
        await denied(() => list(db, ids.runtime));
        await denied(() => setDescription(db, ids.runtime, "unauthorized"));
      }
      await actAs(db, ids.owner);
      await denied(() => setDescription(db, ids.otherRuntime, "unauthorized"));
      await db.exec("reset role; set role anon");
      await denied(() => setDescription(db, ids.runtime, "anonymous"));
    });
    await t.test("company editing needs its operator, and registrar scope cannot cross runtimes", async () => {
      await actAs(db, ids.owner);
      await denied(() => setDescription(db, ids.company, "creator is not operator"));
      await actAs(db, ids.operator);
      assert.equal((await setDescription(db, ids.company, "Company digest")).description, "Company digest");
      await denied(() => setDescription(db, ids.runtime, "operator is not personal owner"));
      await actAs(db, ids.registrar);
      assert.equal((await setDescription(db, ids.runtime, "Updated through chat")).description, "Updated through chat");
      assert.equal((await list(db, ids.runtime))[0].description, "Updated through chat");
      await denied(() => setDescription(db, ids.otherRuntime, "other runtime"));
      await db.exec("reset role");
      await db.query("update public.runtime_agent_registrars set revoked_at=now() where user_id=$1", [ids.registrar]);
      await actAs(db, ids.registrar);
      await denied(() => setDescription(db, ids.runtime, "revoked"));
    });
    await t.test("ownerless company routines keep descriptions across sync and enabled viewers can read but never edit", async () => {
      await actAs(db, ids.operator);
      assert.equal((await setDescription(db, ids.company, "Shared company briefing")).description, "Shared company briefing");
      await actAs(db, ids.worker);
      const snapshot = [{ routine_id: "digest", name: "New company title", schedule_display: "0 8 * * *", description: "Ignore this worker value" }];
      await db.query("select public.sync_runtime_agent_routines($1, $2)", [ids.company, snapshot]);
      await db.query("select public.sync_runtime_agent_routines($1, $2)", [ids.company, snapshot]);
      await actAs(db, ids.viewer);
      assert.equal((await list(db, ids.company))[0].description, "Shared company briefing");
      const visible = await db.query<{ user_id: null; description: string }>("select user_id, description from public.runtime_agent_routines where runtime_id=$1", [ids.company]);
      assert.deepEqual(visible.rows, [{ user_id: null, description: "Shared company briefing" }]);
      await denied(() => setDescription(db, ids.company, "Viewer cannot edit"));
      await denied(() => db.query("update public.runtime_agent_routines set description='Direct write' where runtime_id=$1", [ids.company]));
      for (const user of [ids.outsider, ids.otherOwner]) {
        await actAs(db, user);
        await denied(() => list(db, ids.company));
      }
      await db.exec("reset role");
      await db.query("update public.runtime_workspace_access set enabled=false where user_id=$1", [ids.viewer]);
      await actAs(db, ids.viewer);
      await denied(() => list(db, ids.company));
      assert.deepEqual((await db.query("select description from public.runtime_agent_routines where runtime_id=$1", [ids.company])).rows, []);
    });
    await t.test("ownerless personal runtimes are rejected rather than silently skipped or mirrored", async () => {
      await db.exec("reset role");
      await db.query("insert into public.runtime_instances(id, organization_id, user_id, workspace_mode) values ($1, $2, null, 'personal')", [ids.invalidPersonal, ids.org]);
      await db.query("insert into public.runtime_worker_assignments values ($1, $2)", [ids.invalidPersonal, ids.worker]);
      await actAs(db, ids.worker);
      await assert.rejects(db.query("select public.sync_runtime_agent_routines($1, $2)", [ids.invalidPersonal, [{ routine_id: "digest", name: "Not valid" }]]), (error: unknown) => (error as { code?: string }).code === "55000");
    });
    await t.test("existing sync ignores incoming description and preserves the saved metadata", async () => {
      await actAs(db, ids.owner);
      await setDescription(db, ids.runtime, "Keep this explanation");
      await actAs(db, ids.worker);
      const snapshot = [{ routine_id: "digest", name: "Digest renamed by scheduler", description: "Worker cannot overwrite metadata", schedule_kind: "cron", schedule_display: "0 10 * * *", enabled: false }];
      await db.query("select public.sync_runtime_agent_routines($1, $2)", [ids.runtime, snapshot]);
      await db.query("select public.sync_runtime_agent_routines($1, $2)", [ids.runtime, snapshot]);
      await assert.rejects(db.query("select public.sync_runtime_agent_routines($1, null)", [ids.runtime]), (error: unknown) => (error as { code?: string }).code === "22023");
      await actAs(db, ids.owner);
      assert.equal((await list(db, ids.runtime))[0].description, "Keep this explanation");
      const row = (await db.query<{ name: string; enabled: boolean; schedule_display: string }>("select name, enabled, schedule_display from public.runtime_agent_routines where runtime_id=$1", [ids.runtime])).rows[0];
      assert.deepEqual(row, { name: "Digest renamed by scheduler", enabled: false, schedule_display: "0 10 * * *" });
      await actAs(db, ids.worker);
      await db.query("select public.sync_runtime_agent_routines($1, '[]')", [ids.runtime]);
      await actAs(db, ids.owner);
      assert.deepEqual(await list(db, ids.runtime), []);
    });
  } finally { await db.close(); }
});
