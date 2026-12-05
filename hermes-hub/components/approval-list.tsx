"use client";

import { ShieldCheck } from "lucide-react";
import { InlineApprovalCard } from "@/components/inline-approval-card";
import { EmptyState, Stack } from "@/components/ui";
import type { ActionApproval } from "@/lib/hermes/approvals";
export type { ActionApproval } from "@/lib/hermes/approvals";

export function ApprovalList({ initialApprovals }: { initialApprovals: ActionApproval[] }) {
  if (!initialApprovals.length) {
    return (
      <EmptyState
        description="No actions are waiting for your decision."
        icon={<ShieldCheck aria-hidden="true" />}
        title="Nothing waiting on you"
        tone="plain"
      />
    );
  }
  return <Stack>{initialApprovals.map((approval) => <InlineApprovalCard key={approval.id} approval={approval} />)}</Stack>;
}
