import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
async function fixture(file:string){
 const calls:Array<{name:string;args:unknown[]}> = [];
 const deps:Record<string,unknown>={"next/server":{NextResponse:Response},"@/lib/hermes/dashboard-identity":{DashboardAuthError:class extends Error{},requireDashboardIdentity:async()=>({})},"@/lib/hermes/agent-hub":{getAssigneePresence:async()=>null},"@/lib/hermes/preview":{previewMode:false},"@/lib/hermes/shared-task-access":{canReadTaskForRuntime:async(...args:unknown[])=>{calls.push({name:"access",args});return true;}},"@/lib/hermes/worker-bridge":{getWorkerTaskDetail:async(...args:unknown[])=>{calls.push({name:"detail",args});return {board:"research",runs:[]};}},"@/lib/supabase/server":{createClient:async()=>({rpc:async(...args:unknown[])=>{calls.push({name:"rpc",args});return {data:"op",error:null};}})}};
 const js=ts.transpileModule(await readFile(new URL(file,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const methods:Record<string,(...args:unknown[])=>Promise<Response>>={};new Function("require","exports",js)((name:string)=>{assert.ok(name in deps,name);return deps[name];},methods);return {calls,methods};
}
test("task detail carries board through authorization and native read",async()=>{
 const app=await fixture("../../app/api/tasks/[taskId]/route.ts");
 const result=await app.methods.GET(new Request("https://hub.test/api/tasks/same?runtimeId=runtime&board=research"),{params:Promise.resolve({taskId:"same"})});
 assert.equal(result.status,200);assert.equal(app.calls.find(c=>c.name==="access")?.args.at(-1),"research");assert.equal(app.calls.find(c=>c.name==="detail")?.args.at(-1),"research");
});
test("named task actions enqueue scoped ops and invalid board never enqueues",async()=>{
 const app=await fixture("../../app/api/tasks/[taskId]/route.ts");
 const post=(board:string)=>app.methods.POST(new Request("https://hub.test/api/tasks/same",{method:"POST",body:JSON.stringify({runtimeId:"runtime",board,action:"comment",text:"hello"})}),{params:Promise.resolve({taskId:"same"})});
 assert.equal((await post("research")).status,202);
 const call=app.calls.find(c=>c.name==="rpc");assert.equal(call?.args[0],"enqueue_scoped_agent_task_op");assert.equal((call?.args[1] as {target_board:string}).target_board,"research");
 assert.equal((await post("../default")).status,400);assert.equal(app.calls.filter(c=>c.name==="rpc").length,1);
});
