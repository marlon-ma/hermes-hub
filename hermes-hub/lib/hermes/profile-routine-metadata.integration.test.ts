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
  await db.exec(`
    create table public.agent_definitions(id uuid primary key, allowed boolean default true, job_hunt boolean default false);
    create table public.agent_installations(id uuid primary key, runtime_id uuid, organization_id uuid, agent_definition_id uuid, profile text, display_name text, status text);
    create function private.can_view_agent_definition(target uuid) returns boolean language sql stable security definer set search_path = '' as $$ select allowed from public.agent_definitions where id = target $$;
    create function private.can_run_agent_definition(target uuid) returns boolean language sql stable security definer set search_path = '' as $$ select allowed and not coalesce(current_setting('test.read_only', true), 'false')::boolean from public.agent_definitions where id = target $$;
    create function private.is_job_hunt_agent_definition(target uuid) returns boolean language sql stable security definer set search_path = '' as $$ select job_hunt from public.agent_definitions where id = target $$;
    create function private.job_hunt_runtime_allowed(target uuid) returns boolean language sql stable as $$ select false $$;
  `);
  for (const [n, profile, active, allowed, jobHunt] of [[21, "researcher", "active", true, false], [22, "writer", "active", true, false], [23, "archived", "archived", true, false], [24, "private", "active", false, false], [25, "job-hunt", "active", true, true]]) {
    await db.query("insert into public.agent_definitions values ($1,$2,$3)", [uuid(Number(n)), allowed, jobHunt]);
    await db.query("insert into public.agent_installations values ($1,$2,$3,$4,$5,$5,$6)", [uuid(Number(n)+10), ids.runtime, ids.org, uuid(Number(n)), profile, active]);
  }
  const migration = await readFile(new URL("20260909008000_profile_routine_metadata.sql", migrations), "utf8");
  await db.exec(migration);
  return db;
}


async function rows(db: PGlite, profile: string) {
  return (await db.query<{ value: Array<{ routine_id: string; profile: string; description: string }> }>("select public.list_runtime_profile_routines($1,$2) as value", [ids.runtime, profile])).rows[0].value;
}
const snapshot = [{ routine_id: "digest", name: "Digest", schedule_display: "0 9 * * *" }];
const denied = (operation: () => Promise<unknown>) => assert.rejects(operation, (error: unknown) => (error as { code?: string }).code === "42501");

test("profile identity isolates collisions, legacy sync, descriptions, and restricted profiles", async () => {
  const db = await bootstrap();
  try {
    assert.equal((await db.query("select column_name from information_schema.columns where table_name='runtime_agent_routines' and column_name='profile'")).rows.length, 1, "Profile scope must be migrated");
    await actAs(db, ids.worker);
    for (const profile of ["researcher", "writer"]) await db.query("select public.sync_runtime_profile_routines($1,$2,$3)", [ids.runtime, profile, snapshot]);
    for (const profile of ["missing", "archived", "job-hunt"]) await denied(() => db.query("select public.sync_runtime_profile_routines($1,$2,$3)", [ids.runtime, profile, snapshot]));
    await db.query("select public.sync_runtime_agent_routines($1,$2)", [ids.runtime, []]);
    await actAs(db, ids.owner);
    assert.equal((await rows(db,"researcher")).length, 1);
    assert.equal((await rows(db,"writer")).length, 1);
    assert.deepEqual((await db.query<{ value: unknown[] }>("select public.list_runtime_routines($1) as value", [ids.runtime])).rows[0].value, []);
    await db.query("select public.set_runtime_profile_routine_description($1,$2,$3,$4)", [ids.runtime,"researcher","digest","Research only"]);
    assert.equal((await rows(db,"researcher"))[0].description,"Research only");
    assert.equal((await rows(db,"writer"))[0].description,"");
    await assert.rejects(db.query("select public.set_runtime_routine_description($1,$2,$3)",[ids.runtime,"digest","legacy must not write named"]), (error: unknown) => (error as { code?: string }).code === "P0002");
    for (const profile of ["missing", "archived", "private", "job-hunt"]) await denied(() => rows(db, profile));
    const roster = (await db.query<{ value: Array<{ profile: string }> }>("select public.list_runtime_routine_profiles($1) as value",[ids.runtime])).rows[0].value;
    assert.deepEqual(roster.map(row => row.profile).sort(), ["default","researcher","writer"]);
    await actAs(db, ids.worker);
    await db.query("select public.sync_runtime_profile_routines($1,$2,$3)",[ids.runtime,"private",snapshot]);
    await db.query("select public.sync_runtime_profile_routines($1,$2,$3)",[ids.runtime,"researcher",snapshot]);
    await actAs(db,ids.owner);
    assert.equal((await rows(db,"researcher"))[0].description,"Research only");
    const visible = (await db.query<{ profile: string }>("select profile from public.runtime_agent_routines where runtime_id=$1",[ids.runtime])).rows.map(row=>row.profile).sort();
    assert.deepEqual(visible,["researcher","writer"]);
    await db.exec("reset role; update public.agent_installations set status='archived' where profile='researcher'");
    await actAs(db,ids.owner); await denied(()=>rows(db,"researcher"));
    assert.deepEqual((await db.query<{ profile: string }>("select profile from public.runtime_agent_routines where runtime_id=$1",[ids.runtime])).rows.map(row=>row.profile),["writer"]);
    await actAs(db,ids.outsider); await denied(()=>rows(db,"writer"));
    await denied(()=>db.query("select public.set_runtime_profile_routine_description($1,$2,$3,$4)",[ids.runtime,"writer","digest","no"]));
  } finally { await db.close(); }
});

test("profile metadata preserves company operator and registrar boundaries and rejects malformed snapshots atomically", async () => {
  const db = await bootstrap();
  try {
    await db.query("insert into public.agent_installations values ($1,$2,$3,$4,'researcher','Researcher','active')",[uuid(60),ids.company,ids.org,uuid(21)]);
    await actAs(db,ids.worker);
    await db.query("select public.sync_runtime_profile_routines($1,$2,$3)",[ids.company,"researcher",snapshot]);
    await db.query("select public.sync_runtime_profile_routines($1,$2,$3)",[ids.runtime,"researcher",snapshot]);
    await assert.rejects(db.query("select public.sync_runtime_profile_routines($1,$2,$3)",[ids.runtime,"researcher",[{routine_id:"../invalid"}]]), (error: unknown)=>(error as {code?:string}).code === "22023");
    await actAs(db,ids.owner); assert.equal((await rows(db,"researcher")).length,1);
    for (const profile of [null,"../researcher"]) await assert.rejects(db.query("select public.list_runtime_profile_routines($1,$2)",[ids.runtime,profile]),(error: unknown)=>(error as {code?:string}).code === "22023");
    const set = (runtime: string, value: string) => db.query("select public.set_runtime_profile_routine_description($1,'researcher','digest',$2)",[runtime,value]);
    await actAs(db,ids.owner); await db.exec("set test.read_only = 'true'");
    await denied(()=>set(ids.runtime,"read-only definition"));
    const readOnlyRoster = (await db.query<{value:Array<{profile:string;can_control:boolean}>}>("select public.list_runtime_routine_profiles($1) as value",[ids.runtime])).rows[0].value;
    assert.equal(readOnlyRoster.find(row=>row.profile==="researcher")?.can_control,false);
    await db.exec("set test.read_only = 'false'");
    await actAs(db,ids.viewer); await denied(()=>set(ids.company,"viewer"));
    await actAs(db,ids.operator); await set(ids.company,"operator"); await denied(()=>set(ids.runtime,"wrong runtime"));
    await actAs(db,ids.registrar); await set(ids.runtime,"registrar"); await denied(()=>set(ids.company,"wrong runtime"));
    await denied(()=>db.query("select public.list_runtime_profile_routines($1,'job-hunt')",[ids.runtime]));
    await db.exec("reset role; update public.runtime_agent_registrars set revoked_at=now()");
    await actAs(db,ids.registrar); await denied(()=>set(ids.runtime,"revoked"));
    await actAs(db,ids.worker); await db.query("select public.sync_runtime_agent_routines($1,$2)",[ids.runtime,snapshot]);
    await actAs(db,ids.owner);
    const saved = (await db.query<{value: {routine_id:string;name:string;description:string}}>("select public.set_runtime_routine_description($1,'digest','legacy') as value",[ids.runtime])).rows[0].value;
    assert.deepEqual(saved,{routine_id:"digest",name:"Digest",description:"legacy"});
    assert.equal((await rows(db,"researcher"))[0].description,"registrar");
    await actAs(db,ids.worker); await db.query("select public.sync_runtime_profile_routines($1,'researcher','[]'::jsonb)",[ids.runtime]);
    await actAs(db,ids.owner); assert.deepEqual(await rows(db,"researcher"),[]);
    assert.equal((await rows(db,"default"))[0].description,"legacy");
  } finally { await db.close(); }
});
