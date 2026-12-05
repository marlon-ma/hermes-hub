import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
const runtime="00000000-0000-4000-8000-000000000001";
const other="00000000-0000-4000-8000-000000000002";
const message="00000000-0000-4000-8000-000000000003";
test("peer message status resolves the sender parameter without column ambiguity or cross-runtime disclosure",async()=>{
 const db=new PGlite();
 try {
  await db.exec(`create schema private; create role anon; create role authenticated;
   create function private.registrar_serves_runtime(r uuid) returns boolean language sql as $$select r='${runtime}'::uuid$$;
   create table agent_peer_messages(id uuid,sender_runtime_id uuid,target_runtime_id uuid,status text,reply text,error_message text,created_at timestamptz,completed_at timestamptz);
   insert into agent_peer_messages values('${message}','${runtime}','${other}','completed','reply',null,now(),now());`);
  const original=await readFile(new URL('../../supabase/migrations/20260904130000_agent_peer_messages.sql',import.meta.url),'utf8');
  const start=original.indexOf('create or replace function public.agent_peer_message_status(');
  await db.exec(original.slice(start,original.indexOf('$$;',start)+3));
  await assert.rejects(db.query('select agent_peer_message_status($1,$2)',[runtime,message]),/ambiguous/);
  const migration=await readFile(new URL('../../supabase/migrations/20260920000000_peer_message_status_scope.sql',import.meta.url),'utf8').catch(()=>null);
  assert.ok(migration,'Add a forward migration for the reproduced SQL ambiguity');
  await db.exec(migration);
  const rows=await db.query<{value:{status:string,reply:string}}>('select agent_peer_message_status($1,$2) as value',[runtime,message]);
  assert.equal(rows.rows[0].value.status,'completed');assert.equal(rows.rows[0].value.reply,'reply');
  await assert.rejects(db.query('select agent_peer_message_status($1,$2)',[other,message]),/not authorized/);
  await db.exec(`update agent_peer_messages set sender_runtime_id='${other}'`);
  await assert.rejects(db.query('select agent_peer_message_status($1,$2)',[runtime,message]),/did not send/);
 } finally {await db.close();}
});
