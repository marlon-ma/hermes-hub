import type { AgentTemplate } from "@/lib/agent-templates";

/**
 * The two conversation surfaces that belong to agents: building one, and
 * working with one you already have.
 *
 * Each is a chat whose conversation ids share a prefix, which is what lets the
 * runtime's own session list stand in for a database — see
 * `lib/hermes/agent-chat-sessions.ts`. Both the server loader and the client
 * components need these, so they live outside either.
 */

export const AGENT_SETUP_PREFIX = "agent-setup-";
export const AGENT_SETUP_LABEL = "New agent setup";

/** The opening turn belongs to Hermes: the page hands it the skill invocation
 *  so the agent-builder skill asks the first question, instead of this surface
 *  scripting an interview it would then have to keep in sync. */
export function agentSetupPrompt(template: AgentTemplate | null) {
  // Templates carry a role brief (mission, tools, boundaries); hand the whole
  // brief to the builder so its first reply is a concrete proposal, not intake.
  return template ? `/create-agent ${template.brief}` : "/create-agent";
}

export function agentSetupTitle(template: AgentTemplate | null) {
  return template ? `New ${template.name} agent` : AGENT_SETUP_LABEL;
}

export function agentChatPrefix(agentId: string) {
  return `agent-${agentId}-`;
}

/** Historical opening prompt, retained only to recognize old session titles.
 * Existing agent pages stay idle; the server supplies their scope as ephemeral
 * instructions when the person sends a real message. */
export function agentChatPrompt(agentName: string) {
  return `Let's work on my "${agentName}" agent. Use list_agents and skill_view to load its current definition before you answer.`;
}

export function agentChatLabel(agentName: string) {
  return `Working with ${agentName}`;
}

/** A runtime session is titled from its first message. Setup and older agent
 *  conversations began with an instruction rather than a person's message. Those
 *  make useless history entries — `/create-agent`, or the whole "Let's work on
 *  my … agent" seed — so they read as the surface's own label instead. New
 *  conversations send a real title (`conversationTitle` on HermesComposer);
 *  this covers the ones started before that existed. */
export function agentChatTitle(raw: string, seedPrompt: string, fallback: string) {
  const title = raw.trim();
  if (!title || title.startsWith("/")) return fallback;
  const seed = seedPrompt.trim().slice(0, 24);
  if (seed && title.startsWith(seed)) return fallback;
  return title;
}
