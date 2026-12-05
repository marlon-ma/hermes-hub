import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const owner = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const org = "00000000-0000-4000-8000-000000000003";
const installation = "00000000-0000-4000-8000-000000000004";
const runtime = "5ca1ab1e-0000-4000-8000-000000000658";
const definition = "5ca1ab1e-0000-4000-8000-0000000006eb";

test("retained provenance is seeded exactly and accessible only to its active authorized owner", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create schema private;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      create table auth.users(id uuid primary key);
      create table public.organizations(id uuid primary key);
      create table public.agent_definitions(id uuid primary key);
      create table public.agent_installations(id uuid primary key, organization_id uuid, owner_user_id uuid, runtime_id uuid, agent_definition_id uuid, status text);
      create table public.runtime_instances(id uuid primary key, organization_id uuid, user_id uuid, workspace_mode text);
      create table public.runtime_workspace_access(runtime_id uuid, organization_id uuid, user_id uuid, enabled boolean, workspace_mode text);
      create function private.can_view_agent_definition(target uuid) returns boolean language sql stable as $$ select coalesce(current_setting('test.definition_allowed', true), 'true') <> 'false' $$;
      grant usage on schema auth, private to authenticated;
      grant select on all tables in schema public to authenticated;
    `);
    await db.query("insert into auth.users values ($1), ($2)", [owner, other]);
    await db.query("insert into organizations values ($1)", [org]);
    await db.query("insert into agent_definitions values ($1)", [definition]);
    await db.query("insert into runtime_instances values ($1,$2,$3,'personal')", [runtime, org, owner]);
    await db.query("insert into runtime_workspace_access values ($1,$2,$3,true,'personal')", [runtime, org, owner]);
    await db.query("insert into agent_installations values ($1,$2,$3,$4,$5,'active')", [installation, org, owner, runtime, definition]);
    // Same definition in a different runtime must never inherit the known binding.
    await db.query("insert into runtime_instances values ($1,$2,$3,'personal')", [other, org, owner]);
    await db.query("insert into agent_installations values ($1,$2,$3,$4,$5,'active')", [other, org, owner, other, definition]);
    const sql = await readFile(new URL("../../supabase/migrations/20260909007000_agent_cron_provenance.sql", import.meta.url), "utf8");
    await db.exec(sql);
    assert.equal((await db.query<{ name: string | null }>("select to_regclass('public.agent_cron_provenance')::text as name")).rows[0]?.name, "agent_cron_provenance", "Migration must create retained provenance");
    const act = async (id: string) => { await db.exec("reset role"); await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id]); await db.exec("set role authenticated"); };
    const visible = async () => (await db.query("select profile,job_id from agent_cron_provenance")).rows;
    await act(owner);
    assert.deepEqual(await visible(), [{ profile: "default", job_id: "3f884974d129" }]);
    await assert.rejects(db.exec("delete from agent_cron_provenance"), /permission denied/);
    await act(other); assert.deepEqual(await visible(), []);
    await act(owner); await db.exec("set test.definition_allowed = 'false'"); assert.deepEqual(await visible(), []);
    await db.exec("set test.definition_allowed = 'true'");
    await db.exec("reset role; update agent_installations set status = 'archived'; set role authenticated"); assert.deepEqual(await visible(), []);
    await db.exec("reset role; update agent_installations set status = 'active'; update runtime_workspace_access set enabled = false; set role authenticated"); assert.deepEqual(await visible(), []);
    await db.exec(`reset role;
      update runtime_workspace_access set enabled = true;
      alter table agent_installations add column profile text default 'researcher';
      create table runtime_agent_routines(runtime_id uuid,profile text,routine_id text,name text);
      create function private.runtime_routine_profile_registered(r uuid,p text) returns boolean language sql as $$ select exists(select 1 from public.agent_installations where runtime_id=r and profile=p and status='active') $$;
      create function private.can_read_runtime_profile_routines(r uuid,p text) returns boolean language sql security definer as $$ select exists(select 1 from public.runtime_instances where id=r and user_id=auth.uid()) $$;
      insert into runtime_agent_routines values ('${runtime}','researcher','abcdef12','Named job'), ('${runtime}','default','abcdef12','Default collision');
    `);
    await db.exec(await readFile(new URL("../../supabase/migrations/20260909010000_retained_cron_sources.sql", import.meta.url), "utf8"));
    assert.equal((await db.query("select * from runtime_cron_sources")).rows.length,3);
    const exact = (await db.query("select profile,job_id from agent_cron_provenance order by profile")).rows;
    assert.deepEqual(exact,[{profile:"default",job_id:"3f884974d129"},{profile:"researcher",job_id:"abcdef12"}]);
    await db.exec("delete from runtime_agent_routines");
    assert.equal((await db.query("select * from runtime_cron_sources")).rows.length,3,"Native deletion retains history references");
    await act(other); assert.equal((await db.query("select * from runtime_cron_sources")).rows.length,0);
    await act(owner); assert.equal((await db.query("select * from runtime_cron_sources")).rows.length,3);
    await assert.rejects(db.exec("delete from runtime_cron_sources"),/permission denied/);
    // There is deliberately no live jobs table: native deletion cannot erase this provenance.
  } finally { await db.close(); }
});
