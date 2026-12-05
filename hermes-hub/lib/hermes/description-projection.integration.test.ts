import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import test from "node:test";
import {PGlite} from "@electric-sql/pglite";
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
test("description acknowledgements match exact current text, installation and revision; stale confirmations cannot replace newer ones",async()=>{
 const db=new PGlite();
 try{
 await db.exec(`create role anon;create role authenticated;create schema auth;create schema private;
 create function auth.uid() returns uuid language sql as $$select '${id(1)}'::uuid$$;
 create function private.runtime_worker_serves_runtime(r uuid) returns boolean language sql as $$select r='${id(2)}'::uuid$$;
 create function private.can_view_agent_definition(d uuid) returns boolean language sql as $$select d='${id(3)}'::uuid$$;
 create function private.can_read_runtime_profile_routines(r uuid,p text) returns boolean language sql as $$select false$$;
 create table agent_definitions(id uuid primary key,description text,slug text,organization_id uuid default '${id(8)}',owner_user_id uuid default '${id(1)}',job_hunt boolean default false);
 create table runtime_instances(id uuid,organization_id uuid,user_id uuid,workspace_mode text);
 insert into runtime_instances values('${id(2)}','${id(8)}','${id(1)}','personal');
 create function private.is_job_hunt_agent_definition(d uuid) returns boolean language sql as $$select job_hunt from public.agent_definitions where id=d$$;
 create function private.job_hunt_runtime_allowed(r uuid) returns boolean language sql as $$select false$$;
 create table agent_installations(id uuid primary key,runtime_id uuid,agent_definition_id uuid,profile text,display_name text,status text,owner_user_id uuid,organization_id uuid default '${id(8)}');
 insert into agent_definitions(id,description,slug) values('${id(3)}','First','research');
 insert into agent_installations(id,runtime_id,agent_definition_id,profile,display_name,status,owner_user_id) values('${id(4)}','${id(2)}','${id(3)}','research','Research','active','${id(1)}');`);
 await db.exec(await readFile(new URL("../../supabase/migrations/20260909013000_description_projection_ack.sql",import.meta.url),"utf8"));
 const ack=(revision:number,text:string,native=1,status="synced",profile="research")=>db.query<{ok:boolean}>("select ack_runtime_description_projection($1,$2,$3,$4,$5,$6,$7) as ok",[id(2),id(4),profile,revision,hash(text),status,native]);
 const status=async()=> (await db.query<{s:{status:string}}>("select get_agent_description_projection($1) as s",[id(3)])).rows[0].s.status;
 await db.exec("set role authenticated");assert.equal(await status(),"pending");
 assert.equal((await ack(0,"First")).rows[0].ok,true);assert.equal(await status(),"synced");
 assert.equal((await ack(0,"Wrong")).rows[0].ok,false);assert.equal((await ack(0,"First",1,"synced","other")).rows[0].ok,false);
 await db.exec("reset role;update agent_definitions set description='Second';set role authenticated");
 assert.equal(await status(),"pending");assert.equal((await ack(0,"First")).rows[0].ok,false);
 assert.equal((await ack(1,"Second",3,"conflict")).rows[0].ok,true);assert.equal(await status(),"conflict");
 const projection=(await db.query<{native_revision:number}>("select * from list_runtime_description_projections($1)",[id(2)])).rows[0];assert.equal(Number(projection.native_revision),-1);

 assert.equal((await ack(1,"Second",2)).rows[0].ok,false);assert.equal(await status(),"conflict");
 assert.equal((await ack(1,"Second",4)).rows[0].ok,false);assert.equal(await status(),"conflict");
 await db.exec("reset role;update agent_definitions set description='Third';set role authenticated");assert.equal(await status(),"pending");
 assert.equal((await ack(2,"Third",4)).rows[0].ok,true);assert.equal(await status(),"synced");
 await db.exec("reset role;update agent_installations set profile='writer';set role authenticated");assert.equal(await status(),"pending");
 assert.equal((await ack(2,"Third",4)).rows[0].ok,false);
 assert.equal((await ack(2,"Third",1,"synced","writer")).rows[0].ok,true);assert.equal(await status(),"synced");
 await db.exec("reset role;update agent_definitions set job_hunt=true;set role authenticated");
 assert.equal((await db.query("select * from list_runtime_description_projections($1)",[id(2)])).rows.length,0);assert.equal((await ack(2,"Third",2,"synced","writer")).rows[0].ok,false);
 await db.exec(`reset role;update agent_definitions set job_hunt=false;update agent_installations set owner_user_id='${id(9)}';set role authenticated`);
 assert.equal((await db.query("select * from list_runtime_description_projections($1)",[id(2)])).rows.length,0);assert.equal((await ack(2,"Third",2,"synced","writer")).rows[0].ok,false);
 await db.exec("reset role;update agent_installations set status='archived';set role authenticated");assert.equal((await ack(2,"Third",5)).rows[0].ok,false);
 }finally{await db.close();}
});
