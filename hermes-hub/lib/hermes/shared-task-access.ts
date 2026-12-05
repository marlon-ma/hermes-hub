import "server-only";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getTaskRuntimes } from "@/lib/hermes/kanban";

type SupabaseServerClient = Awaited<ReturnType<typeof import("@/lib/supabase/server").createClient>>;

/**
 * May this caller read one Kanban task on one runtime?
 *
 * Two paths, both RLS-enforced:
 *  1. The caller owns/accesses the runtime (runtime_workspace_access) — the
 *     historical owner path, resolved through getTaskRuntimes.
 *  2. The caller holds an active, unexpired agent share grant with a
 *     tasks/both scope whose assignee slug matches the task — the new
 *     grantee path. The runtime_agent_tasks policy added by
 *     agent_share_scope makes this query return a row only when the grant
 *     exists, so a task id alone never widens access.
 *
 * Task content (runs, comments, events, attachments) lives in the owner's
 * container; this check gates the hub API that proxies it.
 */
export async function canReadTaskForRuntime(
  supabase: SupabaseServerClient,
  identity: DashboardIdentity,
  runtimeId: string,
  taskId: string,
  board = "default",
): Promise<boolean> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board)) return false;
  const runtimes = await getTaskRuntimes(identity);
  if (runtimes.some((runtime) => runtime.runtimeId === runtimeId)) return true;
  // Legacy task grants carry no board scope and cannot authorize named boards.
  if (board !== "default") return false;
  const { data } = await supabase
    .from("runtime_agent_tasks")
    .select("id")
    .eq("runtime_id", runtimeId)
    .eq("task_id", taskId)
    .maybeSingle();
  return Boolean(data);
}
