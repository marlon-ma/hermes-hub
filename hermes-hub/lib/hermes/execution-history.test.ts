import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import ts from "typescript";
const runtime="11111111-1111-4111-8111-111111111111", installation="22222222-2222-4222-8222-222222222222";
async function fixture(options:{denied?:boolean;wrongProfile?:boolean}={}) {
 const urls:URL[]=[];let table="";
 const query={select(){return query;},eq(){return query;},maybeSingle:async()=>({data:table==="agent_installations"?{id:installation,runtime_id:runtime,profile:"researcher"}:{id:runtime},error:null}),then(resolve:(value:unknown)=>unknown){return Promise.resolve({data:[{runtime_id:runtime,profile:"default",job_id:"abcdef12"}],error:null}).then(resolve);}};
 const deps:Record<string,unknown>={"server-only":{},"@/lib/supabase/server":{createClient:async()=>({from:(name:string)=>{table=name;return query;},rpc:async()=>({data:options.denied?[]:[{installation_id:installation,profile:"researcher"}],error:null})})},"@/lib/hermes/worker-bridge":{getWorkerBoards:async()=>({available:true,boards:[{slug:"research",runtimeIds:[runtime]}]})}};
 const exports:Record<string,(...args:unknown[])=>Promise<unknown>>={};
 const js=ts.transpileModule(await readFile(new URL('./execution-history.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 new Function('require','exports','process','fetch',js)((name:string)=>{assert.ok(name in deps,name);return deps[name];},exports,{env:{HERMES_HUB_BRIDGE_TOKEN:'test'}},async(url:URL)=>{urls.push(url);const kind=url.searchParams.get('kind'),profile=url.searchParams.get('profile');return Response.json({runtimeId:runtime,profile:options.wrongProfile?'writer':profile,board:url.searchParams.get('board'),kind,available:true,runs:kind==='kanban'?[{id:1,task_id:'same',profile,status:'done',started_at:1,ended_at:2}]:[{id:'exec',job_id:'abcdef12',status:'unknown',claimed_at:'2026-09-09T00:00:00Z'}]});});
 return {load:()=>exports.loadAgentExecutionHistory({userId:'owner',organizationId:'org'},installation) as Promise<{runs:{profile:string;kind:string;status:string}[];unavailable:string[]}>,urls};
}
test('history scopes default Cron by proven job and task runs by actual profile',async()=>{const app=await fixture();const history=await app.load();assert.equal(history.runs.length,3);assert.ok(app.urls.some(url=>url.searchParams.get('profile')==='default'&&url.searchParams.get('job_id')==='abcdef12'));assert.equal(history.runs.find(run=>run.kind==='kanban')?.profile,'researcher');assert.equal(history.runs.find(run=>run.kind==='cron')?.status,'unknown');});
test('revoked installation never reads private native history',async()=>{const app=await fixture({denied:true});await assert.rejects(app.load());assert.equal(app.urls.length,0);});
test('mismatched echoes are unavailable rather than attributed to this Agent',async()=>{const app=await fixture({wrongProfile:true});const history=await app.load();assert.equal(history.runs.length,0);assert.equal(history.unavailable.length,3);});
