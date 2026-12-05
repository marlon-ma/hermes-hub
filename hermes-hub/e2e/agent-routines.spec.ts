import { test, expect } from "@playwright/test";
test.skip(process.env.HERMES_E2E_TASKS !== "true", "requires isolated local fixtures");
test("Agent routines exclude other installations and retain scoped editing", async ({ page }) => {
 const writes: Record<string, unknown>[] = [];
 const routine={id:"same",name:"Weekly digest",scheduleKind:"cron",scheduleDisplay:"0 9 * * *",enabled:true,nextRunAt:null,lastRunAt:null,lastRunOk:null,deliveryTarget:null};
 await page.route("**/api/tasks/routines", async route => {
  if(route.request().method()==="PATCH") { const body=route.request().postDataJSON();writes.push(body);return route.fulfill({json:{routine:{...routine,enabled:false}}}); }
  return route.fulfill({json:{checkedAt:new Date().toISOString(),runtimes:["my-2","my-3"].map(installationId=>({runtimeId:"runtime",installationId,profile:installationId,agentName:installationId,runtimeName:"Personal",available:true,canToggle:true,canAdd:true,error:null,routines:[{...routine,name:installationId==="my-2"?"Weekly digest":"Other Agent routine"}]}))}});
 });
 await page.route("**/api/tasks/routines/history?**",route=>route.fulfill({json:{routineId:"same",installationId:"my-2",runs:[],selectedRun:null,limit:20}}));
 await page.goto("/agents/my-2/routines");
 await expect(page.getByRole("link",{name:"Routines",exact:true})).toHaveAttribute("aria-current","page");
 await expect(page.locator(".scheduled-routine")).toHaveCount(1);
 await expect(page.getByText("Other Agent routine",{exact:true})).toHaveCount(0);
 await page.getByRole("button",{name:"Pause",exact:true}).click();
 await expect.poll(()=>writes.length).toBe(1);expect(writes[0].installationId).toBe("my-2");
 await page.setViewportSize({width:390,height:844});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
