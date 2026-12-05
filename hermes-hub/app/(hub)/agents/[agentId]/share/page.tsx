import { WorkspacePageHeader } from "@/components/workspace-page";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ArrowLeft } from "lucide-react";
import { AgentPageNav } from "@/components/agent-page-nav";
import { AgentTabFeedback } from "@/components/agent-tab-feedback";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { AgentA2AAccess } from "@/components/agent-a2a-access";
import { AgentSharingForm, type ShareGrant } from "@/components/agent-sharing-form";
import { loadA2ATarget } from "@/lib/hermes/a2a";
import { hubBase } from "@/lib/hermes/hub-base";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

type GrantRow = {
  grantee_type: string;
  grantee_user_id: string | null;
  role: string;
  expires_at: string | null;
};

/** An unexpired manager grant for this caller — the share RPC would accept them. */
function hasManagerGrant(grants: GrantRow[], userId: string): boolean {
  const now = Date.now();
  return grants.some(
    (grant) =>
      grant.grantee_type === "user"
      && grant.grantee_user_id === userId
      && grant.role === "manager"
      && (!grant.expires_at || Date.parse(grant.expires_at) > now),
  );
}

export default async function AgentSharePage({ params }: { params: Promise<{ agentId: string }> }) {
  await connection();
  const identity = await requireDashboardIdentity();
  const { agentId } = await params;
  if (!hasSupabaseConfig) return <div className="page workspace-page"><WorkspacePageHeader eyebrow="Share" title="Sharing" description="Shares the workspace, not the runtime behind it." /><AgentPageNav agentId={agentId} active="share" /><AgentTabFeedback title="Share unavailable" message="Connect your workspace to view this agent’s sharing settings." retry={false} /></div>;
  const supabase = await createClient();
  const [definitionResult, grantsResult] = await Promise.all([
    supabase.from("agent_definitions").select("id,name,description,owner_user_id").eq("id", agentId).eq("organization_id", identity.organizationId).maybeSingle(),
    supabase.from("agent_share_grants").select("id,grantee_type,grantee_user_id,grantee_label,role,office_visibility,scope,expires_at").eq("agent_definition_id", agentId).is("revoked_at", null).order("created_at"),
  ]);
  if (definitionResult.error || grantsResult.error) return <AgentTabFeedback title="Sharing unavailable" message="Access details could not be loaded. Try again before changing sharing." />;
  const definition = definitionResult.data;
  if (!definition) notFound();
  // A manager grant exists precisely so a non-owner can run sharing. The share
  // RPCs enforce can_manage_agent_definition themselves — this page only has
  // to stop 404ing for the people that RPC would already accept.
  const isOwner = definition.owner_user_id === identity.userId;
  if (!isOwner && !hasManagerGrant(grantsResult.data ?? [], identity.userId)) notFound();
  const a2a = isOwner ? await loadA2ASection(identity, agentId).catch(() => null) : null;
  const grants: ShareGrant[] = (grantsResult.data ?? []).map((grant) => ({
    expiresAt: grant.expires_at,
    granteeLabel: grant.grantee_label,
    granteeType: grant.grantee_type as ShareGrant["granteeType"],
    id: grant.id,
    officeVisibility: grant.office_visibility,
    role: grant.role,
    scope: (grant.scope === "chat" || grant.scope === "both" ? grant.scope : "tasks") as ShareGrant["scope"],
  }));
  return (
    <div className="page workspace-page">
      {/* The other tabs are owner-only pages; a manager who is not the owner
          gets a back link instead of the strip, so no tab dead-ends in a 404. */}
      <WorkspacePageHeader eyebrow={<>Share</>} title={<>Share {definition.name}</>} description={<>Shares the workspace, not the runtime behind it.</>} actions={isOwner ? undefined : <Link className="soft-button" href={`/agents/${agentId}`}><ArrowLeft size={14} /> {definition.name}</Link>} />
      {isOwner ? <AgentPageNav agentId={agentId} active="share" /> : null}
      <AgentSharingForm key={`${identity.organizationId}:${identity.userId}:${agentId}`} agentId={agentId} initialGrants={grants} owner={isOwner} />
      {isOwner ? a2a ? <AgentA2AAccess key={`${identity.organizationId}:${identity.userId}:${agentId}`} agentId={agentId} cardUrl={a2a.cardUrl} initialTokens={a2a.tokens} ready={a2a.ready} /> : <AgentTabFeedback title="Other agent access unavailable" message="Access tokens could not be loaded. Try again to view and manage them." /> : null}
    </div>
  );
}

/** A2A section inputs: only for the owner, and only meaningful once the
 *  runtime serves A2A (runtime-targets carries a2a_url for it). */
async function loadA2ASection(identity: { userId: string; organizationId: string }, agentId: string) {
  const supabase = await createClient();
  const [installationResult, tokensResult] = await Promise.all([
    supabase.from("agent_installations").select("runtime_id,profile").eq("agent_definition_id", agentId).eq("owner_user_id", identity.userId).eq("organization_id", identity.organizationId).maybeSingle(),
    supabase.from("a2a_peer_tokens").select("id,peer_name,token_prefix,created_at,expires_at,revoked_at,last_used_at").eq("agent_definition_id", agentId).eq("owner_user_id", identity.userId).order("created_at", { ascending: false }),
  ]);
  if (installationResult.error || tokensResult.error) throw new Error("Agent access could not be loaded.");
  const installation = installationResult.data;
  const tokens = tokensResult.data;
  const runtimeId = typeof installation?.runtime_id === "string" ? installation.runtime_id : null;
  const profile = typeof installation?.profile === "string" ? installation.profile : "default";
  let ready = false;
  if (runtimeId) {
    try {
      await loadA2ATarget(runtimeId);
      ready = true;
    } catch {
      ready = false;
    }
  }
  const base = hubBase();
  const agentPath = profile && profile !== "default" ? `/${profile}` : "";
  const cardUrl = ready && runtimeId && base ? `${base}/api/a2a/r/${runtimeId}${agentPath}/.well-known/agent-card.json` : null;
  return { cardUrl, ready, tokens: (tokens ?? []) as Parameters<typeof AgentA2AAccess>[0]["initialTokens"] };
}
