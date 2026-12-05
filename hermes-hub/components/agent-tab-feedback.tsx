"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { RotateCcw } from "lucide-react";
import { EmptyState } from "@/components/ui";

export function AgentTabFeedback({ title, message, retry = true }: { title: string; message: string; retry?: boolean }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  return (
    <EmptyState
      className="agent-tab-feedback"
      tone="raised"
      titleAs="h2"
      title={title}
      description={message}
      role={retry ? "alert" : "status"}
      actions={retry
        ? <button className="secondary-button" disabled={refreshing} onClick={() => startTransition(() => router.refresh())} type="button"><RotateCcw size={14} /> {refreshing ? "Refreshing…" : "Try again"}</button>
        : <Link className="secondary-button" href="/agents">Back to agents</Link>}
    />
  );
}
