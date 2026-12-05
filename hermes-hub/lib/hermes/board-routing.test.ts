import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
async function load(path:string,deps:Record<string,unknown>){
 const js=ts.transpileModule(await readFile(new URL(path,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 const methods:Record<string,(...args:unknown[])=>unknown>={};new Function("require","exports",js)((name:string)=>{assert.ok(name in deps,name);return deps[name];},methods);return methods;
}
test("named boards cannot inherit a legacy per-task share",async()=>{
 let reads=0;
 const methods=await load("./shared-task-access.ts",{"server-only":{},"@/lib/hermes/kanban":{getTaskRuntimes:async()=>[]}});
 const q={select(){return q;},eq(){return q;},maybeSingle:async()=>{reads++;return {data:{id:"shared"}};}};
 assert.equal(await methods.canReadTaskForRuntime({from:()=>q},{},"runtime","same","research"),false);
 assert.equal(reads,0);
 assert.equal(await methods.canReadTaskForRuntime({from:()=>q},{},"runtime","same"),true);
});
test("task keys distinguish identical IDs across boards and preserve default deep links",async()=>{
 const methods=await load("../../components/task-board-shared.tsx",{"lucide-react":{},"react/jsx-runtime":{}});
 assert.equal(methods.taskKey({runtimeId:"runtime",id:"same"}),"runtime:same");
 assert.equal(methods.taskKey({runtimeId:"runtime",id:"same",board:"research"}),"runtime:research:same");
});

test("review actions follow pinned native statuses and proven current review claim",async()=>{
 const methods=await load("../../components/task-board-shared.tsx",{"lucide-react":{},"react/jsx-runtime":{}});
 assert.equal(typeof methods.nativeReviewActions,"function");
 assert.deepEqual(methods.nativeReviewActions({status:"done"},null),{request:false,changes:false,reopen:false});
 assert.deepEqual(methods.nativeReviewActions({status:"ready"},null),{request:true,changes:false,reopen:false});
 assert.deepEqual(methods.nativeReviewActions({status:"review"},null),{request:false,changes:false,reopen:true});
 const detail={runs:[{runRef:4,status:"running"}],events:[{kind:"review_requested",runId:3,payload:{}},{kind:"claimed",runId:4,payload:{source_status:"review"}}]};
 assert.equal((methods.nativeReviewActions({status:"running"},detail) as {changes:boolean}).changes,true);
 assert.equal((methods.nativeReviewActions({status:"running"},{...detail,runs:[{runRef:5,status:"running"}]}) as {changes:boolean}).changes,false);
});
