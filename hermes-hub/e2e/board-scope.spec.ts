import {test,expect} from "@playwright/test";
test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires isolated local fixtures");
const runtimeId="00000000-0000-4000-8000-0000000000a1";
const companyId="00000000-0000-4000-8000-0000000000b1";
test("board switch remounts identical task IDs and scopes detail and actions",async({page})=>{
 const reads:string[]=[];const writes:Record<string,unknown>[]=[];
 await page.route("**/api/tasks/boards",r=>r.fulfill({json:{available:true,boards:[{slug:"default",name:"Default",runtimeIds:[runtimeId]},{slug:"research",name:"Research",runtimeIds:[companyId]}]}}));
 await page.route("**/api/tasks/stream**",r=>r.fulfill({status:200,contentType:"text/event-stream",body:": fixture\n\n"}));
 await page.route("**/api/tasks/suggestions",r=>r.fulfill({json:{suggestions:[]}}));
 await page.route("**/api/tasks/assignees",r=>r.fulfill({json:{assignees:[]}}));
 await page.route(/\/api\/tasks\?/,r=>{const board=new URL(r.request().url()).searchParams.get("board")??"default";return r.fulfill({json:{board:{board,available:true,syncedAt:new Date().toISOString(),tasks:[{id:"same",runtimeId:board==="default"?runtimeId:companyId,board,title:`${board} task`,status:"todo",assignee:"researcher",priority:0,attachments:[],parents:[],children:[],createdAt:new Date().toISOString(),consecutiveFailures:0}],versions:{}},runtimes:[{runtimeId,displayName:"My Saad",workspaceMode:"personal",isDefault:true},{runtimeId:companyId,displayName:"Company",workspaceMode:"company",isDefault:false}]}});});
 await page.route(/\/api\/tasks\/same(?:\?|$)/,r=>{
  if(r.request().method()==="POST"){writes.push(r.request().postDataJSON());return r.fulfill({status:202,json:{opId:"00000000-0000-4000-8000-000000000009"}});}
  const board=new URL(r.request().url()).searchParams.get("board")??"default";reads.push(board);return r.fulfill({json:{detail:{board,body:`${board} exact detail`,runs:[],comments:[],events:[],parents:[],children:[]},presence:null}});
 });
 await page.goto("/tasks");await expect(page.getByText("default task",{exact:true})).toBeVisible();
 await page.getByLabel("Choose board",{exact:true}).selectOption("research");await expect(page).toHaveURL(/board=research/);
 await expect(page.getByText("research task",{exact:true})).toBeVisible();await expect(page.getByText("default task",{exact:true})).toHaveCount(0);
 await page.getByText("research task",{exact:true}).click();await expect(page.getByText("research exact detail",{exact:false})).toBeVisible();expect(reads.at(-1)).toBe("research");
 await page.getByRole("button",{name:"To ready",exact:true}).click();await expect.poll(()=>writes.length).toBe(1);expect(writes[0].board).toBe("research");
});
