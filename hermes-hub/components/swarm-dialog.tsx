"use client";
import * as Dialog from "@radix-ui/react-dialog";
import { useEffect,useState } from "react";
import { X } from "lucide-react";
import { FieldStack,SelectField,TextAreaField,TextField } from "@/components/ui";
type Source={runtimeId:string;displayName:string;agents:{installationId:string;name:string}[]};
export default function SwarmDialog({board,runtimeIds,onClose,onQueued}:{board:string;runtimeIds:string[];onClose:()=>void;onQueued:(opId:string,runtimeId:string)=>void}) {
 const [sources,setSources]=useState<Source[]>([]),[runtime,setRuntime]=useState(""),[goal,setGoal]=useState(""),[workers,setWorkers]=useState([{installationId:"",title:""}]),[verifier,setVerifier]=useState(""),[synthesizer,setSynthesizer]=useState(""),[error,setError]=useState<string|null>(null),[busy,setBusy]=useState(false),[loaded,setLoaded]=useState(false);
 const [requestId]=useState(()=>crypto.randomUUID());
 const [submitted,setSubmitted]=useState(false);
 useEffect(()=>{const controller=new AbortController();void fetch('/api/tasks/swarm',{signal:controller.signal,cache:'no-store'}).then(async response=>{const payload=await response.json();if(!response.ok||!Array.isArray(payload.runtimes))throw Error('Agent choices could not be loaded. Close and try again.');setSources(payload.runtimes);setLoaded(true);}).catch(error=>{if(!controller.signal.aborted)setError(error.message);});return()=>controller.abort();},[]);
 const available=sources.filter(source=>runtimeIds.includes(source.runtimeId)&&source.agents.length>0),agents=available.find(source=>source.runtimeId===runtime)?.agents??[];
 const choices=(empty:string)=><><option value="">{empty}</option>{agents.map(agent=><option key={agent.installationId} value={agent.installationId}>{agent.name}</option>)}</>;
 async function submit(event:React.FormEvent){event.preventDefault();setBusy(true);setError(null);setSubmitted(true);try{const response=await fetch('/api/tasks/swarm',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({runtimeId:runtime,board,goal,workers,verifier,synthesizer,requestId})});const payload=await response.json();if(!response.ok||!payload.opId)throw Error(payload.error??'The request was not confirmed. Retry the same request.');onQueued(payload.opId,runtime);onClose();}catch(error){setError(error instanceof Error?error.message:'The request was not confirmed.');}finally{setBusy(false);}}
 return <Dialog.Root defaultOpen onOpenChange={open=>{if(!open&&!busy)onClose();}}><Dialog.Portal><Dialog.Overlay className="dialog-overlay"/><Dialog.Content className="dialog-content task-new" style={{maxHeight:"85dvh",overflowY:"auto"}}>
  <div className="task-new-head"><div><Dialog.Title className="dialog-title">Collaborative task</Dialog.Title><Dialog.Description className="dialog-description">Workers contribute in parallel, a reviewer checks their work, and a final writer combines the result.</Dialog.Description></div><Dialog.Close asChild><button className="icon-button" aria-label="Close" disabled={busy}><X size={17}/></button></Dialog.Close></div>
  <form className="task-new-form" onSubmit={submit}>
   <fieldset disabled={busy||submitted} style={{border:0,padding:0,margin:0,display:'grid',gap:'1rem'}}>
    <FieldStack label="Workspace" htmlFor="swarm-runtime"><SelectField id="swarm-runtime" required value={runtime} onChange={event=>{setRuntime(event.target.value);setWorkers([{installationId:"",title:""}]);setVerifier("");setSynthesizer("");}}><option value="">Choose workspace</option>{available.map(source=><option key={source.runtimeId} value={source.runtimeId}>{source.displayName}</option>)}</SelectField></FieldStack>
    <FieldStack label="Goal" htmlFor="swarm-goal"><TextAreaField id="swarm-goal" required maxLength={4000} rows={3} value={goal} onChange={event=>setGoal(event.target.value)}/></FieldStack>
    {workers.map((worker,index)=><div key={index} style={{display:'grid',gap:'.5rem'}}><FieldStack label={`Worker ${index+1}`} htmlFor={`swarm-worker-${index}`}><SelectField id={`swarm-worker-${index}`} required value={worker.installationId} onChange={event=>setWorkers(workers.map((row,i)=>i===index?{...row,installationId:event.target.value}:row))}>{choices('Choose Agent')}</SelectField></FieldStack><FieldStack label={`Worker ${index+1} task`} htmlFor={`swarm-task-${index}`}><TextField id={`swarm-task-${index}`} required maxLength={300} pattern="[^:\r\n]+" value={worker.title} onChange={event=>setWorkers(workers.map((row,i)=>i===index?{...row,title:event.target.value}:row))}/></FieldStack>{workers.length>1?<button type="button" className="ghost-button" onClick={()=>setWorkers(workers.filter((_,i)=>i!==index))}>Remove worker {index+1}</button>:null}</div>)}
    {workers.length<8?<button type="button" className="secondary-button" onClick={()=>setWorkers([...workers,{installationId:"",title:""}])}>Add worker</button>:null}
    <FieldStack label="Reviewer" htmlFor="swarm-verifier"><SelectField id="swarm-verifier" required value={verifier} onChange={event=>setVerifier(event.target.value)}>{choices('Choose reviewer')}</SelectField></FieldStack>
    <FieldStack label="Final writer" htmlFor="swarm-synthesizer"><SelectField id="swarm-synthesizer" required value={synthesizer} onChange={event=>setSynthesizer(event.target.value)}>{choices('Choose final writer')}</SelectField></FieldStack>
   </fieldset>
   {loaded&&!available.length?<p>No runnable Agents are available on this board.</p>:null}{error?<p role="alert">{error}</p>:null}
   {submitted&&error?<p>The submitted request is kept unchanged so retrying cannot create duplicate work. Close to compose a different request.</p>:null}
   <button className="primary-button" type="submit" disabled={busy||!loaded||!available.length}>{busy?'Queuing…':submitted?'Retry same request':'Start collaborative task'}</button>
  </form>
 </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
