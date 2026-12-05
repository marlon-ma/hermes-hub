"use client";

import { Lightbulb, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { CompanyPublishDialog } from "@/components/company-publish-dialog";
import { Panel, SectionHeader, Tile, TileList } from "@/components/ui";

type Proposal = {
  id: string;
  title: string;
  summary: string;
  content: string;
  sourceConversationId: string;
  proposedAt: string | null;
};

/** "Saad suggests teaching the company" — a dismissible stack of agent-drafted
 *  learning proposals, mirrored out of the owner's private container by the
 *  runtime worker. Absent entirely when there is nothing pending.
 *
 *  Consent model: the card only STAGES a draft. Review & submit opens the
 *  normal CompanyPublishDialog (same consent checkboxes, same live redaction
 *  preview), so the submission that reaches the Learning Inbox is made by the
 *  human, under RLS that records the human as submitted_by. Dismiss or submit
 *  also deletes the draft file inside the container via a worker job. */
export function LearningProposalsCard() {
  const [proposals, setProposals] = useState<Proposal[]>([]);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/personal/learning-proposals");
      if (!response.ok) return;
      const payload = (await response.json()) as { proposals?: Proposal[] };
      setProposals(payload.proposals ?? []);
    } catch {
      // The card is purely additive; a failed load just leaves it absent.
    }
  }, []);

  useEffect(() => {
    // Deferred a tick, matching the codebase pattern for on-mount fetches so
    // the effect never sets state synchronously during the first render.
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function resolve(id: string, action: "submit" | "dismiss") {
    setProposals((current) => current.filter((proposal) => proposal.id !== id));
    try {
      await fetch(`/api/personal/learning-proposals/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
    } catch {
      // Already optimistically removed; the worker reconciliation pass keeps
      // the container state honest either way.
    }
  }

  if (proposals.length === 0) return null;

  return (
    <Panel as="div" aria-label="Saad suggests teaching the company" className="learning-proposals" pad="md">
      <SectionHeader
        as="h3"
        hint="Nothing is shared until you submit it for review."
        title={<><Lightbulb aria-hidden="true" size={15} style={{ verticalAlign: "-2px", marginRight: "6px" }} />Saad suggests teaching the company</>}
      />
      <TileList well>
        {proposals.map((proposal, index) => (
          <Tile
            align="start"
            description={proposal.summary || "Drafted from a recent conversation."}
            index={index}
            key={proposal.id}
            static
            title={proposal.title}
            trailing={
              <>
                <CompanyPublishDialog
                  content={proposal.content}
                  conversationId={
                    // The candidates route requires [a-zA-Z0-9_-]{1,80}; an
                    // agent-written conversation id may not comply, so sanitize
                    // and fall back to the proposal's own id.
                    proposal.sourceConversationId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) ||
                    `proposal-${proposal.id}`
                  }
                  initialSummary={proposal.summary}
                  initialTitle={proposal.title}
                  onSubmitted={() => void resolve(proposal.id, "submit")}
                  triggerLabel="Review & submit"
                  workspaceMode="personal"
                />
                <button
                  aria-label={`Dismiss “${proposal.title}”`}
                  className="ghost-button"
                  onClick={() => void resolve(proposal.id, "dismiss")}
                  type="button"
                >
                  <X aria-hidden="true" size={14} /> Dismiss
                </button>
              </>
            }
          />
        ))}
      </TileList>
    </Panel>
  );
}
