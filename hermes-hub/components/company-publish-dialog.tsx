"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { BookUp, Check, Eye, LoaderCircle, ShieldAlert, ShieldCheck } from "lucide-react";
import { FormEvent, useEffect, useState } from "react";
import { redactContent, type RedactionResult } from "@/lib/redaction-patterns";
import { Note } from "@/components/ui";
import styles from "./manage-workspace.module.css";

const HIGHLIGHT_LIMIT = 5000;

type SubmittedCandidate = {
  id: string;
  sanitized_content?: string;
  sensitive_data_detected?: boolean;
  redaction_replacements?: number;
};

/** The stored text with every [REDACTED:*] token highlighted, truncated so a
 *  20k-character paste cannot stall the dialog. */
function HighlightedPreview({ text }: { text: string }) {
  const truncated = text.length > HIGHLIGHT_LIMIT;
  const shown = truncated ? text.slice(0, HIGHLIGHT_LIMIT) : text;
  const parts = shown.split(/(\[REDACTED:[a-z]+\])/g);
  return (
    <div>
      <pre className={styles.redactPre}>
        {parts.map((part, index) =>
          /^\[REDACTED:[a-z]+\]$/.test(part) ? <mark key={index}>{part}</mark> : part,
        )}
      </pre>
      {truncated ? (
        <p className="small faint" style={{ marginTop: "6px" }}>
          Showing first 5,000 characters.
        </p>
      ) : null}
    </div>
  );
}

export function CompanyPublishDialog({
  content,
  conversationId,
  workspaceMode,
  initialTitle = "",
  initialSummary = "",
  triggerLabel = "Publish to Company",
  onSubmitted,
}: {
  content: string;
  conversationId: string;
  workspaceMode: "company" | "personal";
  /** Prefill for agent-drafted proposals ("Saad suggests…"). The human still
   *  reviews, edits, consents, and submits — drafting never bypasses that. */
  initialTitle?: string;
  initialSummary?: string;
  triggerLabel?: string;
  onSubmitted?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(initialTitle);
  const [summary, setSummary] = useState(initialSummary);
  const [draft, setDraft] = useState(content);
  const [confirmed, setConfirmed] = useState(false);
  const [credit, setCredit] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<"idle" | "submitted" | "error">("idle");
  const [submitted, setSubmitted] = useState<SubmittedCandidate | null>(null);
  const [preview, setPreview] = useState<RedactionResult>(() => redactContent(content));
  const [showStored, setShowStored] = useState(false);

  // Live redaction on every draft change, debounced so a fast typist is not
  // re-scanning 20k characters per keystroke. Same pattern module the server
  // enforces with, so this preview cannot drift from what gets stored.
  useEffect(() => {
    const timer = window.setTimeout(() => setPreview(redactContent(draft)), 300);
    return () => window.clearTimeout(timer);
  }, [draft]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!confirmed || submitting) return;
    setSubmitting(true);
    setResult("idle");
    const response = await fetch("/api/company-learning/candidates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: draft, conversationId, credit, summary, title, workspaceMode }),
    });
    const payload = (await response.json().catch(() => null)) as
      | { candidate?: SubmittedCandidate }
      | null;
    setSubmitting(false);
    if (response.ok) {
      const candidate = payload?.candidate ?? null;
      setSubmitted(candidate);
      // Drifted-bundle safety net: the success state shows the server truth
      // either way; the needle makes a real drift findable.
      if (
        candidate &&
        typeof candidate.redaction_replacements === "number" &&
        candidate.redaction_replacements !== preview.replacements
      ) {
        console.warn(
          `redaction_preview_drift client=${preview.replacements} server=${candidate.redaction_replacements}`,
        );
      }
      setResult("submitted");
      onSubmitted?.();
    } else {
      setResult("error");
    }
  }

  const hits = preview.replacements;

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button className="publish-learning-button" type="button">
          <BookUp size={13} /> {triggerLabel}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content learning-dialog">
          <Dialog.Title className="dialog-title">Teach the Company Brain</Dialog.Title>
          <Dialog.Description className="dialog-description">
            Review exactly what Stack may learn. Nothing is shared until an admin approves it.
          </Dialog.Description>
          {result === "submitted" ? (
            <div style={{ display: "grid", gap: "10px" }}>
              <div className="learning-success">
                <Check size={20} /> Submitted to the Learning Inbox for review.
              </div>
              {submitted?.sanitized_content ? (
                <>
                  <p className="small faint" style={{ margin: 0 }}>
                    This is exactly what reviewers will see:
                  </p>
                  <HighlightedPreview text={submitted.sanitized_content} />
                </>
              ) : null}
            </div>
          ) : (
            <form className="learning-form" onSubmit={submit}>
              <label><span>Title</span><input maxLength={160} required value={title} onChange={(event) => setTitle(event.target.value)} /></label>
              <label><span>Why this helps Stack</span><textarea maxLength={1000} required rows={3} value={summary} onChange={(event) => setSummary(event.target.value)} /></label>

              <Note aria-live="polite" tone={hits > 0 ? "attention" : "positive"} icon={hits > 0 ? <ShieldAlert aria-hidden="true" /> : <ShieldCheck aria-hidden="true" />}>
                <span style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ flex: 1 }}>
                    {hits > 0
                      ? `${hits} item${hits === 1 ? "" : "s"} will be replaced with [REDACTED:*] markers`
                      : "No sensitive patterns detected"}
                  </span>
                  {hits > 0 ? (
                    <button
                      className="text-button"
                      onClick={() => setShowStored((current) => !current)}
                      type="button"
                    >
                      <Eye size={13} /> {showStored ? "Edit the draft" : "Preview exactly what will be stored"}
                    </button>
                  ) : null}
                </span>
              </Note>

              {showStored && hits > 0 ? (
                <HighlightedPreview text={preview.redacted} />
              ) : (
                <label><span>Sanitized learning</span><textarea maxLength={20000} required rows={8} value={draft} onChange={(event) => setDraft(event.target.value)} /></label>
              )}

              <label className="learning-confirm">
                <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                <ShieldCheck size={16} /> I reviewed this and removed customer data, credentials, and personal information.
              </label>
              <label className="learning-confirm">
                <input type="checkbox" checked={credit} onChange={(event) => setCredit(event.target.checked)} />
                <BookUp size={16} /> Credit me by name if this is published. Unchecked, it ships as
                {" "}&#8220;a Stack teammate&#8221;.
              </label>
              {result === "error" ? <p className="learning-error">Could not submit. Review the fields and try again.</p> : null}
              <div className="dialog-actions">
                <Dialog.Close asChild><button className="ghost-button" type="button">Cancel</button></Dialog.Close>
                <button className="primary-button" disabled={!confirmed || submitting} type="submit">
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <BookUp size={15} />}
                  {" "}{hits > 0 ? "Submit redacted version for review" : "Submit for review"}
                </button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
