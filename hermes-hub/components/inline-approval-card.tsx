"use client";

import type { ChatUiIntent } from "@/lib/hermes/chat-ui-intent";
import { editableEmailApproval, parseEmailApprovalEdit, type EmailApprovalEdit } from "@/lib/hermes/email-approval-edit";
import { emailApprovalPreview } from "@/lib/hermes/approval-presentation";
import { Check, Clock3, LoaderCircle, ShieldCheck, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApprovalBody, approvalTitle } from "@/components/approval-details";
import { approvalStatus, resolveActionApproval, type ActionApproval } from "@/lib/hermes/approvals";
import styles from "./inline-approval-card.module.css";

export function InlineApprovalCard({ approval, preview = false, onIntent }: { approval: ActionApproval; preview?: boolean; onIntent?: (intent: ChatUiIntent) => void }) {
  const [decision, setDecision] = useState<ActionApproval["status"] | null>(null);
  const [saving, setSaving] = useState<"approved" | "denied" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const email = emailApprovalPreview(approval);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => ({ to: email?.to.join(", ") ?? "", cc: email?.cc.join(", ") ?? "", bcc: email?.bcc.join(", ") ?? "", subject: email?.subject ?? "", body: email?.incomplete ? "" : email?.body ?? "" }));
  const [savedEdit, setSavedEdit] = useState<EmailApprovalEdit | null>(approval.email_edit ?? null);
  const confirmedEdit = savedEdit ?? approval.email_edit;
  const displayedApproval = confirmedEdit ? { ...approval, payload_summary: { ...approval.payload_summary, preview_truncated: false, arguments: { recipient_email: confirmedEdit.to[0], extra_recipients: confirmedEdit.to.slice(1), cc: confirmedEdit.cc, bcc: confirmedEdit.bcc, subject: confirmedEdit.subject, body: confirmedEdit.body, is_html: false } } } : approval;
  const savingRef = useRef(false);
  const status = decision ?? approvalStatus(approval, now);

  useEffect(() => {
    if (status !== "pending") return;
    const remaining = Math.max(0, Date.parse(approval.expires_at) - Date.now());
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(remaining || 1, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [approval.expires_at, status]);

  useEffect(() => {
    function resolved(event: Event) {
      const detail = (event as CustomEvent<{ id: string; decision: ActionApproval["status"]; emailEdit?: EmailApprovalEdit }>).detail;
      if (detail?.id === approval.id) { setDecision(detail.decision); if (detail.emailEdit) setSavedEdit(detail.emailEdit); }
    }
    window.addEventListener("hermes:approval-resolved", resolved);
    return () => window.removeEventListener("hermes:approval-resolved", resolved);
  }, [approval.id]);

  function continueAction() {
    onIntent?.({ action: "approval.continue", source: "native", label: "Continue approved action", surfaceId: `approval:${approval.id}`, payload: { id: approval.id, reference: approval.proposal_ref ?? approval.id, decision: "approved" } });
  }

  async function resolve(next: "approved" | "denied") {
    if (savingRef.current || approvalStatus(approval, Date.now()) !== "pending" || decision) return;
    let edit: EmailApprovalEdit | undefined;
    if (next === "approved" && editing) {
      const addresses = (value: string) => value.split(/[,;]/).map(item => item.trim()).filter(Boolean);
      const parsed = parseEmailApprovalEdit({ ...draft, to: addresses(draft.to), cc: addresses(draft.cc), bcc: addresses(draft.bcc) });
      if (!parsed) { setError("Enter valid email addresses and a complete message (up to 16,000 characters)."); return; }
      edit = parsed;
    }
    savingRef.current = true;
    setSaving(next);
    setError(null);
    try {
      if (preview) {
        setSavedEdit(edit ?? null);
        setDecision(next);
        return;
      }
      await resolveActionApproval(approval.id, next, edit);
      setSavedEdit(edit ?? null);
      setDecision(next);
      if (next === "approved") continueAction();
      window.dispatchEvent(new CustomEvent("hermes:approval-resolved", { detail: { id: approval.id, decision: next, emailEdit: edit } }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Approval could not be saved. Please retry.");
      // A decision may have succeeded elsewhere or outlived a dropped response.
      // Re-read the record; never infer authorization from the failed PATCH.
      try {
        const response = await fetch(`/api/approvals/${encodeURIComponent(approval.id)}`, { cache: "no-store" });
        const payload = await response.json() as { approval?: ActionApproval };
        if (response.ok && payload.approval) {
          const current = approvalStatus(payload.approval, Date.now());
          if (current !== "pending") { setSavedEdit(payload.approval.email_edit ?? null); setDecision(current); setError(null); }
        }
      } catch { /* The original error remains actionable. */ }
    } finally {
      savingRef.current = false;
      setSaving(null);
    }
  }

  return (
    <article aria-label={approvalTitle(approval)} aria-busy={saving ? true : undefined} className={styles.card} data-approval-id={approval.id}>
      <header className={styles.header}>
        <ShieldCheck aria-hidden="true" size={18} />
        <div><span className={styles.eyebrow}>{preview ? "Preview request" : "Your confirmation"}</span><h3>{approvalTitle(approval)}</h3></div>
      </header>
      {status === "pending" ? editing ? (
        <fieldset className={styles.emailEditor} disabled={saving !== null}>
          <legend>Edit email</legend>
          {(["to", "cc", "bcc", "subject"] as const).map(field => (
            field === "subject" && approval.payload_summary.tool === "GMAIL_REPLY_TO_THREAD" ? null :
            <label key={field}>{({ to: "To", cc: "Cc", bcc: "Bcc", subject: "Subject" })[field]}
              <input value={draft[field]} maxLength={field === "subject" ? 998 : 13000} autoCapitalize="none" spellCheck={field === "subject"} onChange={event => setDraft(current => ({ ...current, [field]: event.target.value }))} />
            </label>
          ))}
          <label>Message<textarea aria-label="Message" rows={8} maxLength={16000} value={draft.body} onChange={event => setDraft(current => ({ ...current, body: event.target.value }))} /></label>
          {email?.incomplete ? <p>The original message is unavailable or shortened. Enter the complete replacement message.</p> : null}
          <p>Your edited message will be sent as plain text. Separate multiple recipients with commas.</p>
        </fieldset>
      ) : <ApprovalBody approval={approval} /> : (
        <details className={styles.receiptDetails}><summary>Review action details</summary><ApprovalBody approval={displayedApproval} /></details>
      )}
      {error ? <p className="inline-error" role="alert">{error}</p> : null}
      {status === "pending" ? (
        <footer className={styles.actions}>
          {editableEmailApproval(approval.payload_summary) ? <button className="ghost-button" disabled={saving !== null} onClick={() => { setEditing(value => !value); setError(null); }} type="button">{editing ? "Cancel edits" : "Edit email"}</button> : null}
          <p>{preview ? "Preview only — no action will run." : "Applies only to this action."}</p>
          <button className="ghost-button" disabled={saving !== null} onClick={() => void resolve("denied")} type="button">
            {saving === "denied" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <X aria-hidden="true" size={15} />} {saving === "denied" ? "Declining…" : "Decline"}
          </button>
          <button className="primary-button" disabled={saving !== null} onClick={() => void resolve("approved")} type="button">
            {saving === "approved" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <Check aria-hidden="true" size={15} />} {saving === "approved" ? "Approving…" : (emailApprovalPreview(approval)?.confirmLabel ?? "Approve once")}
          </button>
        </footer>
      ) : (
        <p className={styles.resolved} role="status">
          {status === "approved" ? <Check aria-hidden="true" size={16} /> : status === "expired" ? <Clock3 aria-hidden="true" size={16} /> : <X aria-hidden="true" size={16} />}
          {status === "approved" ? "Approved. Waiting for the execution result." : status === "denied" ? "Declined. This action was not authorized." : "Expired. Ask the agent for a new request."}
        </p>
      )}
      {status === "approved" && onIntent && !preview ? <button className="ghost-button" onClick={continueAction} type="button">Continue in this chat</button> : null}
    </article>
  );
}

/** The stream supplies only a reference. Fetch even resolved requests so old
 * messages never show active buttons for an already used authorization. */
export function ReferencedApprovalCard({ reference, onIntent }: { reference: string; onIntent?: (intent: ChatUiIntent) => void }) {
  const [approval, setApproval] = useState<ActionApproval | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let failedAttempts = 0;
    let fetching = false;
    let refreshRequested = false;
    let requestController: AbortController | undefined;
    async function refresh() {
      if (controller.signal.aborted || document.visibilityState === "hidden") return;
      if (fetching) { refreshRequested = true; return; }
      window.clearTimeout(timer);
      fetching = true;
      let nextDelay: number | null = 5_000;
      requestController = new AbortController();
      const timeout = window.setTimeout(() => requestController?.abort(), 10_000);
      try {
        const response = await fetch(`/api/approvals/${encodeURIComponent(reference)}`, { signal: requestController.signal, cache: "no-store" });
        const payload = await response.json() as { approval?: ActionApproval; error?: string };
        if (controller.signal.aborted) return;
        if (!response.ok || !payload.approval) {
          if (response.status === 401 || response.status === 403) nextDelay = null;
          if (response.status === 404) {
            failedAttempts++;
            nextDelay = failedAttempts < 10 ? 3_000 : 15_000;
            setError(failedAttempts < 10 ? null : "Still waiting for this request to sync. Retrying automatically…");
            return;
          }
          throw new Error(payload.error ?? "This request could not be loaded.");
        }
        failedAttempts = 0;
        setApproval(payload.approval);
        setError(null);
        if (approvalStatus(payload.approval, Date.now()) !== "pending") nextDelay = null;
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error && cause.name !== "AbortError" ? cause.message : "Connection interrupted. Retrying automatically…");
        }
      } finally {
        window.clearTimeout(timeout);
        fetching = false;
        if (!controller.signal.aborted) {
          if (refreshRequested) { refreshRequested = false; void refresh(); }
          else if (nextDelay !== null) timer = window.setTimeout(() => void refresh(), nextDelay);
        }
      }
    }
    function onSignal() { window.clearTimeout(timer); void refresh(); }
    void refresh();
    window.addEventListener("hermes:approval-resolved", onSignal);
    window.addEventListener("focus", onSignal);
    window.addEventListener("online", onSignal);
    document.addEventListener("visibilitychange", onSignal);
    return () => { controller.abort(); requestController?.abort(); window.clearTimeout(timer); window.removeEventListener("hermes:approval-resolved", onSignal); window.removeEventListener("focus", onSignal); window.removeEventListener("online", onSignal); document.removeEventListener("visibilitychange", onSignal); };
  }, [attempt, reference]);

  if (approval) return <div className={styles.list}>
    {error ? <div className={styles.loading} role="alert">Could not refresh this request. The last loaded details are shown.<button className="ghost-button" onClick={() => setAttempt((value) => value + 1)} type="button">Retry</button></div> : null}
    <InlineApprovalCard approval={approval} key={approval.id} onIntent={onIntent} />
  </div>;
  return <div className={styles.loading} role={error ? "alert" : "status"}>{error ?? "Loading the action for your review…"}{error ? <button className="ghost-button" onClick={() => setAttempt((value) => value + 1)} type="button">Retry</button> : <LoaderCircle aria-hidden="true" className="spin" size={15} />}</div>;
}
