import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import type { RoutineCatalog } from "./routine-types.ts";
const runtimeId = "00000000-0000-4000-8000-000000000001";
const researcher = "00000000-0000-4000-8000-000000000002";
const writer = "00000000-0000-4000-8000-000000000003";
const identity = {userId:"owner",organizationId:"org"};
async function fixture(options: {denied?:boolean;wrongScope?:boolean} = {}) {
  const requests: Array<{url:string;body:Record<string,unknown>|null}> = [];
  const reads: unknown[][] = [];
  const rpcs: Array<{name:string;input:Record<string,unknown>}> = [];
  const states: Record<string,boolean> = {default:true,researcher:true,writer:true};
  const created = new Set<string>();
  const routine = (profile:string,id="same")=>({id,profile,name:"Daily",scheduleKind:"cron",scheduleDisplay:"0 9 * * *",enabled:states[profile],lastRunAt:null,nextRunAt:null,lastRunOk:null,deliveryTarget:null});
  let table="";
  const query = {select(){return query;},eq(){return query;},maybeSingle:async()=>({data:table==="runtime_cron_sources"?null:{id:runtimeId},error:null}),then(resolve:(v:unknown)=>unknown){return Promise.resolve({data:[{runtime_id:runtimeId,workspace_mode:"personal",display_name:"My Saad"}],error:null}).then(resolve);}};
  const deps:Record<string,unknown> = {"server-only":{},"@/lib/hermes/company-brain-access":{canManageCompanyBrain:async()=>false},"@/lib/hermes/routine-output":{readRoutineOutput:async(...args:unknown[])=>{reads.push(args);return {routineId:"same",runs:[],selectedRun:null,limit:20};}},"@/lib/supabase/server":{createClient:async()=>({from:(name:string)=>{table=name;return query;},rpc:async(name:string,input:Record<string,unknown>)=>{
    rpcs.push({name,input});
    if(name==="list_runtime_routine_profiles")return {data:[{profile:"default",installation_id:null,agent_definition_id:null,display_name:"Default",can_control:true},{profile:"researcher",installation_id:researcher,agent_definition_id:researcher,display_name:"Researcher",can_control:!options.denied},{profile:"writer",installation_id:writer,agent_definition_id:writer,display_name:"Writer",can_control:true}],error:null};
    if(name.startsWith("list_runtime_"))return {data:[{routine_id:"same",description:String(input.target_profile??"default")}],error:null};
    if(name.startsWith("set_runtime_"))return {data:{routine_id:"same",profile:input.target_profile,description:input.target_description},error:null};
    throw Error(name);
  }})}};
  const compiled=ts.transpileModule(await readFile(new URL("./runtime-routines.ts",import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const methods:Record<string,(...args:unknown[])=>Promise<unknown>>={};
  new Function("require","exports","fetch","process",compiled)((name:string)=>{assert.ok(name in deps,name);return deps[name];},methods,async(raw:string|URL,init?:RequestInit)=>{
    const url=new URL(raw);const body=init?.body?JSON.parse(String(init.body)):null;requests.push({url:String(url),body});const profile=String(body?.profile??url.searchParams.get("profile")??"default");
    if(body){if(body.op==="patch")states[profile]=Boolean(body.enabled);if(body.op==="add"){created.add(profile);return Response.json({ok:true,routine:routine(profile,"new")});}return Response.json({ok:true});}
    return Response.json({profile,routines:[routine(options.wrongScope?"default":profile),...(created.has(profile)?[routine(profile,"new")]:[])],ops:{patch:["enabled"],run:true,remove:true,add:true}});
  },{env:{HERMES_HUB_BRIDGE_TOKEN:"test",HERMES_WORKER_BRIDGE_URL:"http://bridge"}});
  return {methods,requests,reads,rpcs,states};
}
test("colliding native IDs retain separate profile catalogs and writes",async()=>{
  const app=await fixture();const catalog=await app.methods.getRuntimeRoutines(identity) as RoutineCatalog;
  assert.equal(catalog.runtimes.length,3,"Each authorized profile needs a distinct source");
  await app.methods.setRuntimeRoutineEnabled(identity,{runtimeId,installationId:researcher,routineId:"same",enabled:false});
  assert.equal(app.states.researcher,false);assert.equal(app.states.default,true);assert.equal(app.states.writer,true);
  const posts=app.requests.filter(r=>r.body);assert.equal(posts[0].body?.profile,"researcher");
  await app.methods.getRuntimeRoutineOutput(identity,{runtimeId,installationId:writer,routineId:"same"});assert.deepEqual(app.reads[0],[runtimeId,"same",undefined,"writer"]);
  await app.methods.setRuntimeRoutineDescription(identity,{runtimeId,installationId:writer,routineId:"same",description:"writer only"});
  assert.ok(app.rpcs.some(r=>r.name==="set_runtime_profile_routine_description"&&r.input.target_profile==="writer"));
});
test("unknown archived or read-only installations cannot execute or silently use default",async()=>{
  for(const installationId of ["00000000-0000-4000-8000-000000000099",researcher]){
    const app=await fixture({denied:true});await assert.rejects(app.methods.runRuntimeRoutine(identity,{runtimeId,installationId,routineId:"same"}),/permission|authorized|available/i);assert.equal(app.requests.length,0);
  }
});
test("scope-mismatched scheduler rows are unavailable rather than reassigned",async()=>{
  const app=await fixture({wrongScope:true});const catalog=await app.methods.getRuntimeRoutines(identity) as RoutineCatalog;
  assert.equal(catalog.runtimes.find(r=>r.installationId===researcher)?.available,false);
});
test("creation uses the selected installation profile and exact returned native ID",async()=>{
  const app=await fixture();assert.equal(typeof app.methods.createRuntimeRoutine,"function");
  const result=await app.methods.createRuntimeRoutine(identity,{runtimeId,installationId:researcher,name:"Daily",schedule:"0 9 * * *",prompt:"Research",deliver:"local"}) as {id:string;profile:string};
  assert.equal(result.id,"new");assert.equal(result.profile,"researcher");assert.ok(app.requests.some(r=>r.body?.op==="add"&&r.body.profile==="researcher"));
});
