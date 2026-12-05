"use client";

import * as Dialog from "@radix-ui/react-dialog";
import {
  Building2,
  Check,
  LoaderCircle,
  Share2,
  ShieldAlert,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { formatRelativeDeadline } from "@/lib/i18n";

type Grant = {
  grantee_label: string;
  grantee_type: "organization" | "user";
  id: string;
  revoked_at: string | null;
  /** Phase 2 receipt: when a named recipient first opened their copy. */
  viewed_at?: string | null;
};

type ShareState = {
  messageCount: number;
  project: { grants: Grant[]; id: string; message_count: number; title: string } | null;
  scan: { detected: number; positions: number[] };
};

type Audience = "person" | "company";

export function ConversationShareDialog({
  conversationId,
  onOpenChange,
  open,
  title,
  workspaceMode,
}: {
  conversationId: string;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  title: string;
  workspaceMode: "company" | "personal";
}) {
  const [state, setState] = useState<ShareState | null>(null);
  // Starts true: the dialog is conditionally mounted, so it always opens
  // straight into a load. Setting it inside the effect would be a synchronous
  // setState during render-effect, which the hooks lint rightly rejects.
  const [loading, setLoading] = useState(true);
  const [audience, setAudience] = useState<Audience>("person");
  const [email, setEmail] = useState("");
  // Default to redacting. If the scan found nothing this is a no-op, and if it
  // found something the safer choice should be the one already selected.
  const [redact, setRedact] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  // Sharing detected secrets as written takes two clicks (phase 2): the first
  // arms the button, the second sends. Mirrors the Company-Brain redaction
  // preview's "you saw it, you chose it" shape without another dialog.
  const [armedAsWritten, setArmedAsWritten] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // No synchronous setState here — `error` starts null and both callers
  // (submit, revoke) clear it themselves before awaiting a reload.
  const load = useCallback(async () => {
    try {
      const response = await fetch(
        `/api/hermes/conversations/${encodeURIComponent(conversationId)}/share?workspace=${workspaceMode}`,
        { cache: "no-store" },
      );
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(body?.error || "This conversation could not be read.");
      setState({
        messageCount: body.messageCount ?? 0,
        project: body.project
          ? {
              grants: body.project.shared_project_grants ?? [],
              id: body.project.id,
              message_count: body.project.message_count ?? 0,
              title: body.project.title ?? "",
            }
          : null,
        scan: body.scan ?? { detected: 0, positions: [] },
      });
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "This conversation could not be read.");
    } finally {
      setLoading(false);
    }
  }, [conversationId, workspaceMode]);

  useEffect(() => {
    // Fetch-on-mount. The dialog is conditionally mounted, so this runs once
    // per open and the state it sets lands in async continuations, not during
    // the effect. The rule cannot see that through the callback, so it is
    // suppressed here the same way app-shell.tsx does for its one-time sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (audience === "person" && !email.trim()) return;
    if ((state?.scan.detected ?? 0) > 0 && !redact && !armedAsWritten) {
      setArmedAsWritten(true);
      return;
    }
    setArmedAsWritten(false);
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/hermes/conversations/${encodeURIComponent(conversationId)}/share`,
        {
          body: JSON.stringify({
            email: audience === "person" ? email.trim() : "",
            redact,
            shareAll: audience === "company",
            title,
            workspaceMode,
          }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        },
      );
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(body?.error || "This conversation could not be shared.");
      toast.success(
        audience === "company"
          ? "Shared with everyone at Stack."
          : `Shared with ${email.trim()}.`,
      );
      setEmail("");
      await load();
    } catch (shareError) {
      const message = shareError instanceof Error ? shareError.message : "This conversation could not be shared.";
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  async function revoke(grantId: string) {
    setError(null);
    try {
      const response = await fetch(
        `/api/hermes/conversations/${encodeURIComponent(conversationId)}/share`,
        {
          body: JSON.stringify({ grantId }),
          headers: { "Content-Type": "application/json" },
          method: "DELETE",
        },
      );
      if (!response.ok) {
        const body = await response.json().catch(() => undefined);
        throw new Error(body?.error || "Access could not be removed.");
      }
      toast.success("Access removed.");
      await load();
    } catch (revokeError) {
      const message = revokeError instanceof Error ? revokeError.message : "Access could not be removed.";
      setError(message);
      toast.error(message);
    }
  }

  const activeGrants = (state?.project?.grants ?? []).filter((grant) => !grant.revoked_at);
  const detected = state?.scan.detected ?? 0;

  return (
    <Dialog.Root onOpenChange={onOpenChange} open={open}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content share-dialog">
          <div className="share-dialog-head">
            <div>
              <Dialog.Title className="dialog-title">Share this conversation</Dialog.Title>
              <Dialog.Description className="dialog-description">
                Recipients get a copy they can read, in their own My Saad. They never reach your
                runtime, your other conversations, or anything you say after this.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button aria-label="Close" className="icon-button" type="button"><X size={17} /></button>
            </Dialog.Close>
          </div>

          {loading ? (
            <p className="share-dialog-loading"><LoaderCircle className="spin" size={15} /> Reading the conversation…</p>
          ) : (
            <>
              {detected > 0 ? (
                <div className="share-warning" role="status">
                  <ShieldAlert aria-hidden="true" size={18} />
                  <div>
                    <strong>
                      {detected} possible secret{detected === 1 ? "" : "s"} in this conversation
                    </strong>
                    <small>
                      Message{state!.scan.positions.length === 1 ? "" : "s"}{" "}
                      {state!.scan.positions.map((position) => position + 1).join(", ")}. Tokens,
                      keys, and email addresses are detected automatically — prose is not, so read
                      it yourself too.
                    </small>
                    <div className="share-redact-choice">
                      <label>
                        <input checked={redact} onChange={() => { setRedact(true); setArmedAsWritten(false); }} type="radio" />
                        Replace them with [REDACTED]
                      </label>
                      <label>
                        <input checked={!redact} onChange={() => setRedact(false)} type="radio" />
                        Share as written
                      </label>
                    </div>
                  </div>
                </div>
              ) : null}

              <form className="share-form" onSubmit={submit}>
                <div className="share-audience">
                  <button
                    data-active={audience === "person"}
                    onClick={() => setAudience("person")}
                    type="button"
                  >
                    <UserRound aria-hidden="true" size={17} />
                    <strong>Someone specific</strong>
                    <small>Lands in their My Saad chat list. If they have not set
                    one up yet, it waits there until they do.</small>
                  </button>
                  <button
                    data-active={audience === "company"}
                    onClick={() => setAudience("company")}
                    type="button"
                  >
                    <Building2 aria-hidden="true" size={17} />
                    <strong>Everyone at Stack</strong>
                    <small>Listed under Agents · Stack. Not pushed to anyone.</small>
                  </button>
                </div>

                {audience === "person" ? (
                  <label className="share-email">
                    <span>Stack work email</span>
                    <input
                      autoComplete="off"
                      maxLength={320}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="teammate@example.com"
                      type="email"
                      value={email}
                    />
                  </label>
                ) : null}

                {error ? <p className="share-error" role="alert">{error}</p> : null}

                <div className="share-actions">
                  <small>{state?.messageCount ?? 0} messages</small>
                  <button
                    className="primary-button"
                    disabled={submitting || (audience === "person" && !email.trim())}
                    type="submit"
                  >
                    {submitting ? <LoaderCircle className="spin" size={15} /> : <Share2 size={15} />}
                    {submitting
                      ? "Sharing…"
                      : armedAsWritten
                        ? "Share with secrets as written — confirm"
                        : "Share"}
                  </button>
                </div>
              </form>

              {activeGrants.length ? (
                <div className="share-grants">
                  <strong>
                    Shared with {activeGrants.length}{" "}
                    {activeGrants.length === 1 ? "audience" : "audiences"}
                  </strong>
                  {activeGrants.map((grant) => (
                    <div className="share-grant-row" key={grant.id}>
                      {grant.grantee_type === "organization"
                        ? <Building2 aria-hidden="true" size={15} />
                        : <UserRound aria-hidden="true" size={15} />}
                      <span>{grant.grantee_label}</span>
                      {grant.grantee_type === "user" ? (
                        <span className="share-grant-receipt">
                          {grant.viewed_at
                            ? `Seen ${formatRelativeDeadline(grant.viewed_at)}`
                            : "Not opened yet"}
                        </span>
                      ) : null}
                      <button
                        aria-label={`Remove access for ${grant.grantee_label}`}
                        className="icon-button"
                        onClick={() => void revoke(grant.id)}
                        type="button"
                      >
                        <Trash2 aria-hidden="true" size={14} />
                      </button>
                    </div>
                  ))}
                  <small>
                    <Check aria-hidden="true" size={12} /> Removing access replaces their copy with
                    a revoked notice. It does not unsee what someone already read, and copies
                    already continued into someone&apos;s Saad remain theirs.
                  </small>
                </div>
              ) : null}
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
