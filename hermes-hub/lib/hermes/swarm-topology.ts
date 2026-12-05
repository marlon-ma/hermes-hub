import type {KanbanComment,KanbanTask} from './kanban-types';
export type SwarmTopology={rootId:string;workers:string[];verifier:string;synthesizer:string};
/** Native blackboard comments are the native topology representation. */
export function swarmTopology(rootId:string,comments:KanbanComment[]):SwarmTopology|null {
 let topology:SwarmTopology|null=null;
 const valid=(id:unknown):id is string=>typeof id==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id);
 for(const comment of comments){
  if(!comment.body.startsWith('[swarm:blackboard] '))continue;
  try{const update=JSON.parse(comment.body.slice('[swarm:blackboard] '.length));if(update.key!=='topology')continue;const value=update.value;
   if(!value||value.root_id!==rootId||!Array.isArray(value.worker_ids)||value.worker_ids.length<1||value.worker_ids.length>8||!value.worker_ids.every(valid)||!valid(value.verifier_id)||!valid(value.synthesizer_id)) {topology=null;continue;}
   const ids=[rootId,...value.worker_ids,value.verifier_id,value.synthesizer_id];
   if(new Set(ids).size!==ids.length){topology=null;continue;}
   topology={rootId,workers:value.worker_ids,verifier:value.verifier_id,synthesizer:value.synthesizer_id};
  }catch{continue;}
 }
 return topology;
}
export function swarmProgress(topology:SwarmTopology,root:KanbanTask,tasks:KanbanTask[]) {
 const ids=[...topology.workers,topology.verifier,topology.synthesizer];
 const scoped=tasks.filter(task=>task.runtimeId===root.runtimeId&&(task.board??'default')===(root.board??'default'));
 const rows=ids.map(id=>scoped.find(task=>task.id===id)??null);
 const completed=rows.filter(task=>task?.status==='done').length;
 return {rows,completed,total:ids.length,complete:completed===ids.length,missing:rows.some(row=>row===null)};
}
