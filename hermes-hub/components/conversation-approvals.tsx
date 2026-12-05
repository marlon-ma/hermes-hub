"use client";

import type { ChatUiIntent } from "@/lib/hermes/chat-ui-intent";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { InlineApprovalCard } from "@/components/inline-approval-card";
import { partitionConversationApprovals, type ActionApproval, type ApprovalMessage } from "@/lib/hermes/approvals";
import styles from "./inline-approval-card.module.css";

export function ConversationApprovals({ conversationId, messages, workspaceMode, onIntent, active = true }: { conversationId: string; messages: ApprovalMessage[]; workspaceMode: "company" | "personal"; active?: boolean; onIntent?: (intent: ChatUiIntent) => void }) {
  const [approvals, setApprovals] = useState<ActionApproval[]>([]);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const review = useSearchParams().get("review") === "approvals";

  useEffect(() => {
    if (workspaceMode !== "personal" || !active) return;
    const controller = new AbortController();
    let resolutionTimer: number | undefined;
    let fetching = false;
    async function refresh() {
      if (fetching || document.visibilityState === "hidden") return;
      fetching = true;
      try {
        const response = await fetch("/api/approvals?include=items", { signal: controller.signal, cache: "no-store" });
        const payload = await response.json() as { approvals?: ActionApproval[]; error?: string; preview?: boolean };
        if (!response.ok || !Array.isArray(payload.approvals)) throw new Error(payload.error ?? "Pending requests could not be loaded.");
        setApprovals(payload.approvals);
        setPreview(payload.preview === true);
        setError(null);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Pending requests could not be loaded.");
      } finally { fetching = false; if (!controller.signal.aborted) setLoaded(true); }
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    const onSignal = () => void refresh();
    window.addEventListener("focus", onSignal);
    const onResolved = () => { window.clearTimeout(resolutionTimer); resolutionTimer = window.setTimeout(onSignal, 2_500); };
    window.addEventListener("hermes:approval-resolved", onResolved);
    document.addEventListener("visibilitychange", onSignal);
    return () => { controller.abort(); window.clearInterval(timer); window.clearTimeout(resolutionTimer); window.removeEventListener("focus", onSignal); window.removeEventListener("hermes:approval-resolved", onResolved); document.removeEventListener("visibilitychange", onSignal); };
  }, [active, attempt, workspaceMode]);

  if (workspaceMode !== "personal" || !active) return null;
  const { contextual, other } = partitionConversationApprovals(approvals, messages);
  if (!approvals.length && !error && !review) return null;
  return (
    <section aria-label="Action confirmations" className={styles.list} data-conversation={conversationId}>
      {review && !loaded ? <p className="small faint" role="status">Loading action requests…</p> : null}
      {error ? <div className={styles.loading} role="alert">{error}<button className="ghost-button" onClick={() => setAttempt((value) => value + 1)} type="button">Retry</button></div> : null}
      {contextual.map((approval) => <InlineApprovalCard key={approval.id} approval={approval} preview={preview} onIntent={onIntent} />)}
      {review && other.length ? <details className={styles.other} open={review || undefined}>
        <summary>{other.length} request{other.length === 1 ? "" : "s"} from other activity</summary>
        <p>These requests belong to your account. They are not linked to this conversation.</p>
        <div className={styles.list}>{other.map((approval) => <InlineApprovalCard key={approval.id} approval={approval} preview={preview} />)}</div>
      </details> : null}
      {review && loaded && !approvals.length && !error ? <p className="small faint">No actions are waiting for your decision.</p> : null}
    </section>
  );
}
