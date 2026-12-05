import { connection } from "next/server";
import { MySaadSetup } from "@/components/my-saad-setup";
import { AgentTabFeedback } from "@/components/agent-tab-feedback";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { getPersonalRuntimeState } from "@/lib/hermes/runtime-queue";
import { hasSupabaseConfig } from "@/lib/supabase/config";

export default async function MySaadPage() {
  await connection();
  if (!hasSupabaseConfig && !previewMode) return <MySaadSetup runtime={null} />;

  const identity = await requireDashboardIdentity();
  const loaded = await getPersonalRuntimeState(identity).then((runtime) => ({ runtime, ok: true as const })).catch(() => ({ runtime: null, ok: false as const }));
  if (!loaded.ok) return <AgentTabFeedback title="Setup status unavailable" message="We could not check whether your agent is ready. Try again to resume setup." />;

  // Ready included: the client component owns the ready hand-off so a
  // provisioning run that finishes while the person is watching gets its one
  // celebration beat before entering chat. A direct visit when already ready
  // redirects immediately (client-side) — same destination as the old server
  // redirect.
  return <MySaadSetup key={`${identity.organizationId}:${identity.userId}`} runtime={loaded.runtime} />;
}
