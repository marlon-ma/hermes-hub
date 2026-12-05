import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {execFile, spawn} from "node:child_process";
import {promisify} from "node:util";
import test from "node:test";
import ts from "typescript";
const exec=promisify(execFile);
async function scripts(){const source=await fs.readFile(new URL("./task-attachment-target.ts",import.meta.url),"utf8");const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;const exports:Record<string,unknown>={};new Function("require","exports",js)((name:string)=>name==="server-only"?{}:fs,exports);return exports;}
test("attachment reader pins named board scope and rejects symlink fallback",async()=>{
 const exports=await scripts();assert.equal(typeof exports.TASK_ATTACHMENT_READ_SCRIPT,"string");
 const root=await fs.mkdtemp(path.join(tmpdir(),"board-attachments-"));
 try{
  for(const board of ["research","writing"]){const dir=path.join(root,"kanban","boards",board,"attachments","same");await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,"report.md"),board);}
  const read=(board:string)=>exec("python3",["-I","-S","-c",String(exports.TASK_ATTACHMENT_READ_SCRIPT),board,"same","report.md",root]);
  assert.equal((await read("research")).stdout,"research");assert.equal((await read("writing")).stdout,"writing");
  await fs.symlink(path.join(root,"kanban","boards","writing"),path.join(root,"kanban","boards","alias"));
  await assert.rejects(read("alias"));await assert.rejects(read("missing"));await assert.rejects(read("../research"));
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test("attachment writes remain within an existing named board and reject symlink targets",async()=>{
 const exports=await scripts();const root=await fs.mkdtemp(path.join(tmpdir(),"board-write-"));
 const write=(board:string,name="report.md")=>new Promise<void>((resolve,reject)=>{
  const child=spawn("python3",["-I","-S","-c",String(exports.TASK_ATTACHMENT_WRITE_SCRIPT),board,"same",name,root],{stdio:["pipe","ignore","ignore"]});
  child.on("error",reject);child.on("close",code=>code===0?resolve():reject(new Error(String(code))));child.stdin.end("new research");
 });
 try{
  for(const board of ["research","writing"]){await fs.mkdir(path.join(root,"kanban","boards",board,"attachments","same"),{recursive:true});}
  const other=path.join(root,"kanban","boards","writing","attachments","same","report.md");await fs.writeFile(other,"writing");
  await write("research");assert.equal(await fs.readFile(path.join(root,"kanban","boards","research","attachments","same","report.md"),"utf8"),"new research");
  await fs.symlink(other,path.join(root,"kanban","boards","research","attachments","same","linked.md"));
  await assert.rejects(write("research","linked.md"));await assert.rejects(write("missing"));assert.equal(await fs.readFile(other,"utf8"),"writing");
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
