import assert from 'node:assert/strict';
import test from 'node:test';
import {swarmTopology,swarmProgress} from './swarm-topology.ts';
import type {KanbanTask,KanbanComment} from './kanban-types.ts';
const root={id:'root',runtimeId:'one',board:'research',status:'done'} as KanbanTask;
const comments=[{body:'[swarm:blackboard] '+JSON.stringify({key:'topology',value:{root_id:'root',worker_ids:['worker'],verifier_id:'reviewer',synthesizer_id:'writer'}})}] as KanbanComment[];
test('planning root done cannot complete collaboration; same IDs elsewhere do not count',()=>{
 const topology=swarmTopology('root',comments)!;assert.ok(topology);
 const wrong=['worker','reviewer','writer'].map(id=>({...root,id,runtimeId:'other'}));
 assert.equal(swarmProgress(topology,root,[root,...wrong]).complete,false);
 const exact=['worker','reviewer','writer'].map(id=>({...root,id}));
 assert.equal(swarmProgress(topology,root,exact).complete,true);
 assert.equal(swarmProgress(topology,root,[...exact.slice(0,2),{...exact[2],status:'running'}]).complete,false);
});
test('malformed topology and another root are not attributed',()=>{
 assert.equal(swarmTopology('other',comments),null);
 assert.equal(swarmTopology('root',[{body:'[swarm:blackboard] '+JSON.stringify({key:'topology',value:{root_id:'root',worker_ids:['root'],verifier_id:'reviewer',synthesizer_id:'writer'}})}] as KanbanComment[]),null);
});
