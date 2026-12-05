import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";
import { getTaskRuntimes } from "@/lib/hermes/kanban";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function failure(error:unknown) {return NextResponse.json({error:error instanceof DashboardAuthError?error.message:"Collaborative work is unavailable. Refresh before retrying."},{status:error instanceof DashboardAuthError?error.status:502});}
export async function GET() {
 try {
  const identity=await requireDashboardIdentity(), db=await createClient();
  const runtimes=await getTaskRuntimes(identity);
  const sources=await Promise.all(runtimes.map(async runtime=>{
   const {data,error}=await db.rpc("list_runtime_routine_profiles",{target_runtime_id:runtime.runtimeId});
   if(error||!Array.isArray(data))throw Error("Roster unavailable");
   return {...runtime,agents:data.filter(row=>row.can_control===true&&typeof row.installation_id==="string"&&uuid.test(row.installation_id)).map(row=>({installationId:row.installation_id,name:row.display_name}))};
  }));
  return NextResponse.json({runtimes:sources},{headers:{"Cache-Control":"no-store"}});
 }catch(error){return failure(error);}
}
export async function POST(request:Request) {
 try {
  const identity=await requireDashboardIdentity();
  if(crossOriginBlocked(request))return NextResponse.json({error:"Cross-origin request rejected."},{status:403});
  if(!rateLimit(`swarm:${identity.userId}`,{limit:10,windowSeconds:60}))return NextResponse.json({error:"Too many requests. Try again shortly."},{status:429});
  const input=await request.json().catch(()=>null);
  if(!input||Array.isArray(input)||Object.keys(input).some(key=>!["runtimeId","board","goal","workers","verifier","synthesizer","requestId"].includes(key))
   || ![input.runtimeId,input.verifier,input.synthesizer,input.requestId].every(value=>typeof value==="string"&&uuid.test(value))
   || typeof input.board!=="string"|| !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.board)
   ||typeof input.goal!=="string"||!input.goal.trim()||input.goal.length>4000
   ||!Array.isArray(input.workers)||input.workers.length<1||input.workers.length>8
   ||input.workers.some((worker:Record<string,unknown>)=>!worker||Object.keys(worker).some(key=>!["installationId","title"].includes(key))||typeof worker.installationId!=="string"||!uuid.test(worker.installationId)||typeof worker.title!=="string"||!worker.title.trim()||worker.title.length>300||/[:\r\n]/.test(worker.title)))return NextResponse.json({error:"Choose Agents, worker tasks, a reviewer, and a final writer."},{status:400});
  const db=await createClient();
  const {data,error}=await db.rpc("enqueue_native_swarm",{target_runtime_id:input.runtimeId,target_board:input.board,target_goal:input.goal.trim(),target_workers:input.workers.map((worker:{installationId:string;title:string})=>({installation_id:worker.installationId,title:worker.title.trim()})),target_verifier:input.verifier,target_synthesizer:input.synthesizer,target_request_id:input.requestId});
  if(error)return NextResponse.json({error:error.code==="42501"?"You cannot run one of these Agents.":"This request could not be queued. Refresh before retrying."},{status:error.code==="42501"?403:409});
  if(typeof data!=="string"||!uuid.test(data))throw Error("Invalid operation");
  return NextResponse.json({opId:data,queued:true},{status:202,headers:{"Cache-Control":"no-store"}});
 }catch(error){return failure(error);}
}
