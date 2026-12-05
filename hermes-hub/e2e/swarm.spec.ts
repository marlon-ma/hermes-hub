import {test,expect} from '@playwright/test';
test.skip(process.env.HERMES_E2E_TASKS!=='true','requires isolated local fixtures');
const runtime='00000000-0000-4000-8000-0000000000a1', researcher='00000000-0000-4000-8000-000000000011',writer='00000000-0000-4000-8000-000000000012';
test('collaborative task keeps exact Agents and same request key after uncertain response',async({page})=>{
 const writes:Record<string,unknown>[]=[];
 await page.route('**/api/tasks/swarm',async route=>{
  if(route.request().method()==='GET')return route.fulfill({json:{runtimes:[{runtimeId:runtime,displayName:'My Saad',agents:[{installationId:researcher,name:'Researcher'},{installationId:writer,name:'Writer'}]}]}});
  writes.push(route.request().postDataJSON());return route.fulfill(writes.length===1?{status:502,json:{error:'Response unavailable. Retry.'}}:{status:202,json:{opId:'00000000-0000-4000-8000-000000000099'}});
 });
 await page.route('**/api/tasks/ops?**',route=>route.fulfill({json:{operations:[{id:'00000000-0000-4000-8000-000000000099',status:'failed',error:'Agent access was revoked.'}]}}));
 await page.goto('/tasks');await page.getByRole('button',{name:'Collaborative task',exact:true}).click();
 const dialog=page.getByRole('dialog');await expect(dialog).toBeVisible();
 await dialog.getByLabel('Workspace',{exact:true}).selectOption(runtime);
 await dialog.getByLabel('Goal',{exact:true}).fill('Research and summarize primary sources');
 await dialog.getByLabel('Worker 1',{exact:true}).selectOption(researcher);
 await dialog.getByLabel('Worker 1 task',{exact:true}).fill('Find primary sources');
 await dialog.getByLabel('Reviewer',{exact:true}).selectOption(writer);
 await dialog.getByLabel('Final writer',{exact:true}).selectOption(writer);
 await dialog.getByRole('button',{name:'Start collaborative task'}).click();
 await expect(dialog.getByRole('alert')).toContainText('Response unavailable');
 await expect(dialog.getByLabel('Goal',{exact:true})).toBeDisabled();
 await dialog.getByRole('button',{name:'Retry same request'}).click();await expect(dialog).toHaveCount(0);
 await expect(page.getByRole('alert').filter({hasText:'Collaborative task could not start'})).toContainText('Agent access was revoked.');
 expect(writes).toHaveLength(2);expect(writes[1]).toEqual(writes[0]);expect(writes[0].workers).toEqual([{installationId:researcher,title:'Find primary sources'}]);
});

test('a native topology link focuses its child on the same board and retains runtime',async({page})=>{
 const reads:URL[]=[];
 await page.route(/\/api\/tasks\/t_[a-z0-9]+(?:\?|$)/,route=>{
  const url=new URL(route.request().url());reads.push(url);const root=url.pathname.endsWith('/t_1b53');
  return route.fulfill({json:{detail:{board:'default',runtimeId:runtime,taskId:root?'t_1b53':'t_7c04',body:root?'Plan':'Worker instructions',runs:[],events:[],parents:[],children:[],comments:root?[{author:'default',body:'[swarm:blackboard] '+JSON.stringify({key:'topology',value:{root_id:'t_1b53',worker_ids:['t_7c04'],verifier_id:'t_9f21',synthesizer_id:'t_4a88'}}),createdAt:new Date().toISOString()}]:[]},presence:null}});
 });
 await page.goto(`/tasks?task=t_1b53&runtime=${runtime}`);
 const dialog=page.getByRole('dialog');
 await expect(dialog.getByRole('region',{name:'Collaborative progress'})).toBeVisible();
 await dialog.getByRole('region',{name:'Collaborative progress'}).getByRole('link',{name:'Collect overnight X and Reddit activity',exact:true}).click();
 await expect(page).toHaveURL(new RegExp(`task=t_7c04`));
 await expect(page.getByRole('dialog').getByRole('heading',{name:'Collect overnight X and Reddit activity'})).toBeVisible();
 await expect.poll(()=>reads.some(url=>url.pathname.endsWith('/t_7c04')&&url.searchParams.get('runtimeId')===runtime)).toBe(true);
});
