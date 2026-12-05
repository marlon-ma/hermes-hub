import "server-only";

import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

/**
 * Agent-to-agent messages the Hub relayed (agent_peer_messages). RLS already
 * scopes rows to installations the signed-in user owns, so this is a plain
 * read; the page only decides which side of each row is "this agent".
 */
export type AgentPeerMessage = {
  id: string;
  direction: "sent" | "received";
  counterpartSlug: string;
  counterpartName: string;
  counterpartAgentId: string | null;
  body: string;
  reply: string | null;
  status: "queued" | "running" | "succeeded" | "failed";
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
};

type Row = {
  id: string;
  sender_installation_id: string;
  sender_slug: string;
  target_installation_id: string;
  body: string;
  reply: string | null;
  status: AgentPeerMessage["status"];
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
};

export async function getAgentPeerMessages(
  identity: DashboardIdentity,
  installationId: string,
  options: { limit?: number } = {},
): Promise<AgentPeerMessage[]> {
  const supabase = await createClient();
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const { data, error } = await supabase
    .from("agent_peer_messages")
    .select("id,sender_installation_id,sender_slug,target_installation_id,body,reply,status,error_message,created_at,completed_at")
    .eq("organization_id", identity.organizationId)
    .or(`sender_installation_id.eq.${installationId},target_installation_id.eq.${installationId}`)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error("Agent messages could not be loaded.");
  const rows = (data ?? []) as Row[];

  const counterpartIds = new Set<string>();
  for (const row of rows) {
    counterpartIds.add(row.sender_installation_id === installationId ? row.target_installation_id : row.sender_installation_id);
  }
  const names = new Map<string, { name: string; slug: string; agentId: string }>();
  if (counterpartIds.size > 0) {
    const { data: installations } = await supabase
      .from("agent_installations")
      .select("id,display_name,agent_definition_id,agent_definitions(slug,name)")
      .in("id", [...counterpartIds]);
    for (const entry of (installations ?? []) as Array<{
      id: string;
      display_name: string;
      agent_definition_id: string;
      agent_definitions: { slug: string; name: string } | { slug: string; name: string }[] | null;
    }>) {
      const definition = Array.isArray(entry.agent_definitions) ? entry.agent_definitions[0] : entry.agent_definitions;
      names.set(entry.id, {
        name: entry.display_name || definition?.name || "Agent",
        slug: definition?.slug ?? "",
        agentId: entry.agent_definition_id,
      });
    }
  }

  return rows.map((row) => {
    const sent = row.sender_installation_id === installationId;
    const counterpartId = sent ? row.target_installation_id : row.sender_installation_id;
    const counterpart = names.get(counterpartId);
    return {
      id: row.id,
      direction: sent ? "sent" : "received",
      counterpartSlug: counterpart?.slug || (sent ? "" : row.sender_slug),
      counterpartName: counterpart?.name || (sent ? "Another agent" : row.sender_slug),
      counterpartAgentId: counterpart?.agentId ?? null,
      body: row.body,
      reply: row.reply,
      status: row.status,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    };
  });
}
