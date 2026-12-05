import { WorkspacePageHeader } from "@/components/workspace-page";
import Link from "next/link";
import { connection } from "next/server";
import { AgentTemplatePicker } from "@/components/agent-template-picker";
import { AgentSetupChat } from "@/components/agent-setup-chat";
import { SaadMascot } from "@/components/saad-mascot";
import {
  AGENT_SETUP_LABEL,
  AGENT_SETUP_PREFIX,
  agentSetupPrompt,
  agentSetupTitle,
} from "@/lib/agent-chat-surfaces";
import { agentTemplates, findAgentTemplate } from "@/lib/agent-templates";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import { loadAgentChatSurface } from "@/lib/hermes/agent-chat-sessions";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { createClient } from "@/lib/supabase/server";

export default async function NewAgentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const [identity, params] = await Promise.all([requireDashboardIdentity(), searchParams]);
  // Preview mode has no Supabase and no runtime bridge — skip the setup gate so
  // the template step (and the builder chat's honest error state) is reachable.
  const supabase = hasSupabaseConfig ? await createClient() : null;
  const setup = supabase
    ? await supabase.from("personal_agent_setups").select("status").eq("organization_id", identity.organizationId).maybeSingle()
    : null;
  // No personal runtime yet: say what is missing instead of bouncing to
  // /my-saad without a word.
  if (hasSupabaseConfig && setup?.data?.status !== "ready") {
    const status = typeof setup?.data?.status === "string" ? setup.data.status.replace(/_/g, " ") : null;
    return (
      <div className="page workspace-page agent-builder-page">
        <WorkspacePageHeader eyebrow={<>New private agent</>} title={<>New agent</>} description={<>Start from a template, or describe a job from scratch.</>} />
        <section className="agent-gate-panel panel" role="status">
          <SaadMascot state="resting" size="compact" />
          <div>
            <h2>Set up My Saad first</h2>
            <p>
              Agents run inside your personal Saad runtime, and yours isn&apos;t ready yet
              {status ? <> (status: <em>{status}</em>)</> : null}. Once it is, come back here to build an agent.
            </p>
            <Link className="primary-button" href="/my-saad">Go to My Saad</Link>
          </div>
        </section>
      </div>
    );
  }
  const requestedTemplate = typeof params.template === "string" ? params.template : null;
  // No template param yet: this is the first step of creation, so show the
  // picker instead of dropping straight into the builder chat. The page header
  // is the only heading here — the tiles need no second title above them.
  if (requestedTemplate === null) {
    return (
      <div className="page workspace-page agent-builder-page">
        <WorkspacePageHeader eyebrow={<>New private agent</>} title={<>New agent</>} description={<>Give a repeatable job an owner. Start from a template, or describe it from scratch.</>} />
        <section className="agent-templates" aria-label="Templates">
          <AgentTemplatePicker templates={agentTemplates} />
        </section>
      </div>
    );
  }
  const template = findAgentTemplate(requestedTemplate);

  // Describing an agent takes several turns. This page used to mint a fresh
  // conversation id on every render, so leaving it — even for another tab in
  // the Hub — came back to a blank page that re-sent `/create-agent`. The
  // conversation was never gone; it is a session in the person's runtime, and
  // this is what finds it again.
  const surface = await loadAgentChatSurface({
    fallbackTitle: AGENT_SETUP_LABEL,
    identity,
    prefix: AGENT_SETUP_PREFIX,
    resumeTitle: agentSetupTitle(template),
    seedPrompt: agentSetupPrompt(template),
  });

  return (
    <div className="page workspace-page agent-builder-page">
      <WorkspacePageHeader eyebrow={<>New private agent</>} title={<>New agent</>} description={<>Describe the job. Hermes picks the tools and builds it.</>} />
      <AgentSetupChat
        conversationId={surface.conversationId}
        history={surface.history}
        initialMessages={surface.messages}
        recoveryPrincipal={chatRecoveryPrincipal(identity)}
        template={template}
      />
    </div>
  );
}
