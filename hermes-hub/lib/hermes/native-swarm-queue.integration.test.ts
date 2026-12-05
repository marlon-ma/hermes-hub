import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {PGlite} from "@electric-sql/pglite";
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
test("native swarm resolves exact active installations and deduplicates only identical authorized requests",async()=>{
 const db=new PGlite();
 try {
 await db.exec(`create role anon;create role authenticated;create schema private;create schema auth;
 create function auth.uid() returns uuid language sql as $$select '${id(1)}'::uuid$$;
 create table runtime_workspace_access(runtime_id uuid,user_id uuid,organization_id uuid,enabled boolean);
 create table agent_installations(id uuid,runtime_id uuid,profile text,status text,organization_id uuid default '${id(3)}',owner_user_id uuid default '${id(1)}',agent_definition_id uuid default '${id(30)}');
 create table runtime_instances(id uuid,organization_id uuid,workspace_mode text,user_id uuid);
 insert into runtime_instances values('${id(2)}','${id(3)}','personal','${id(1)}');
 create function private.can_run_agent_definition(d uuid) returns boolean language sql as $$select d <> '${id(31)}'::uuid$$;
 create function private.can_control_runtime_profile_routines(r uuid,p text) returns boolean language sql as $$select p <> 'forbidden'$$;
 create table runtime_agent_task_ops(id uuid primary key default gen_random_uuid(),organization_id uuid,runtime_id uuid,board text,requested_by uuid,op text,title text,target_task_id text,status text default 'queued',constraint runtime_agent_task_ops_op_check check(op<>'invalid'),constraint task_op_shape check(true));
 insert into runtime_workspace_access values('${id(2)}','${id(1)}','${id(3)}',true);
 insert into agent_installations(id,runtime_id,profile,status) values('${id(4)}','${id(2)}','researcher','active'),('${id(5)}','${id(2)}','reviewer','active'),('${id(6)}','${id(2)}','writer','active'),('${id(7)}','${id(2)}','archived','archived'),('${id(8)}','${id(9)}','elsewhere','active'),('${id(10)}','${id(2)}','forbidden','active');`);
 await db.exec("insert into runtime_agent_task_ops(op,status,title,target_task_id) values('create','done',null,null),('create','failed',null,null)");
 await db.exec(await readFile(new URL("../../supabase/migrations/20260909012000_native_swarm_queue.sql",import.meta.url),"utf8"));
 const enqueue=(worker=id(4),goal="Research goal",request=id(20))=>db.query<{queued:string}>("select enqueue_native_swarm($1,$2,$3,$4,$5,$6,$7) as queued",[id(2),"research",goal,[{installation_id:worker,title:"Read sources"}],id(5),id(6),request]);
 await db.exec(`insert into agent_installations(id,runtime_id,profile,status,agent_definition_id) values('${id(11)}','${id(2)}','default','active','${id(31)}')`);
 await db.exec("set role authenticated");
 const first=(await enqueue()).rows[0].queued;assert.equal((await enqueue()).rows[0].queued,first);
 await assert.rejects(enqueue(id(4),"Different goal"),/different swarm/);
 for(const worker of [id(7),id(8),id(10),id(11)])await assert.rejects(enqueue(worker,"Goal",id(21)),/cannot execute/);
 await db.exec("reset role");
 const rows=(await db.query<{swarm_spec:{workers:{profile:string}[]},board:string}>("select swarm_spec,board from runtime_agent_task_ops where op='swarm'")).rows;
 assert.equal(rows.length,1);assert.equal(rows[0].board,"research");assert.equal(rows[0].swarm_spec.workers[0].profile,"researcher");
 for (const [request,finish] of [[id(20),"done"],[id(22),"failed"]]) {
  await db.exec("set role authenticated");const queued=(await enqueue(id(4),"Research goal",request)).rows[0].queued;
  await db.exec("reset role");await db.query("update runtime_agent_task_ops set status=$1 where id=$2",[finish,queued]);
  const retained=(await db.query<{swarm_spec:unknown,request_digest:string}>("select swarm_spec,request_digest from runtime_agent_task_ops where id=$1",[queued])).rows[0];
  assert.equal(retained.swarm_spec,null);assert.match(retained.request_digest,/^[0-9a-f]{64}$/);
  await db.exec("set role authenticated");assert.equal((await enqueue(id(4),"Research goal",request)).rows[0].queued,queued);
  await assert.rejects(enqueue(id(4),"Changed after finish",request),/different swarm/);
  await db.exec("reset role");
 }
 await db.exec(`update agent_installations set status='archived' where id='${id(4)}';set role authenticated`);
 await assert.rejects(enqueue(),/cannot execute/);
 }finally{await db.close();}
});
