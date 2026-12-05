import Link from 'next/link';
import type {KanbanComment,KanbanTask} from '@/lib/hermes/kanban-types';
import {swarmTopology,swarmProgress} from '@/lib/hermes/swarm-topology';
export function SwarmProgress({root,comments,tasks}:{root:KanbanTask;comments:KanbanComment[];tasks:KanbanTask[]}){
 const topology=swarmTopology(root.id,comments);if(!topology)return null;
 const progress=swarmProgress(topology,root,tasks);
 const stage=(ids:string[],label:string)=><li><strong>{label}</strong><ul>{ids.map(id=>{const task=progress.rows.find(row=>row?.id===id);return <li key={id}><Link href={`/tasks?includeArchived=1&board=${encodeURIComponent(root.board??'default')}&runtime=${encodeURIComponent(root.runtimeId)}&task=${encodeURIComponent(id)}`}>{task?.title??id}</Link> · {task?.status??'Not loaded'}{task?.assignee?` · ${task.assignee}`:''}</li>;})}</ul></li>;
 return <section aria-label="Collaborative progress" className="task-result-progress"><h3>{progress.complete?'Collaboration completed':`Collaboration: ${progress.completed} of ${progress.total} tasks completed`}</h3><p>This card records the plan. The work finishes after all workers, the reviewer, and the final writer complete.</p><ol>{stage(topology.workers,'Workers · parallel')}{stage([topology.verifier],'Reviewer · after workers')}{stage([topology.synthesizer],'Final writer · after review')}</ol>{progress.missing?<p>Some task states are not loaded. Completion has not been confirmed.</p>:null}</section>;
}
