"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Eye, Hand, LoaderCircle, Pause, Play, Square, X } from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { BrowserFloatingPreview } from "@/components/browser-floating-preview";
import { Note, Pill } from "@/components/ui";
import { BROWSER_ACTIVE_STATES, BROWSER_VIEW_STATES, browserChatHref, browserRecovery, browserState } from "@/lib/browser-experience";
import type { BrowserProfile, BrowserSession } from "@/lib/hermes/browser-control";
import type { BrowserSessionControl } from "@/lib/browser-session-controls";

export function BrowserSessionPanel({ session, profile, onRefresh, onContinue, defaultOpen = false }: {
  session: BrowserSession; profile?: BrowserProfile; onRefresh: () => void | Promise<void>;
  onContinue?: (draft: string) => void; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const previewToggleRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const state = browserState(session.status);
  const active = BROWSER_ACTIVE_STATES.has(session.status);
  const watchable = BROWSER_VIEW_STATES.has(session.status) && Boolean(session.liveViewReference);

  async function control(action: BrowserSessionControl, saveLogin = false) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(saveLogin ? "Saving login…" : action === "takeover" ? "Requesting control…" : action === "resume" ? "Returning control…" : action === "cancel" ? "Closing browser…" : "Pausing…");
    setError(null); setNotice(null);
    try {
      if (saveLogin && session.profileId) {
        const saved = await fetch(`/api/browser/profiles/${session.profileId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "complete_auth" }) });
        if (!saved.ok) throw new Error((await saved.json()).error ?? "The login could not be marked ready.");
      }
      const response = await fetch(`/api/browser/sessions/${session.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      if (!response.ok) throw new Error((await response.json()).error ?? "The control request could not be completed.");
      if (action === "takeover") { setOpen(true); setNotice("Control requested. Wait for the preview to say you have control before typing."); }
      if (action === "resume") setNotice("Control returned to the agent. If its reply has already ended, send a follow-up in chat to continue the task.");
      if (action === "cancel") { setOpen(false); setConfirmEnd(false); setNotice("Browser closed. Your conversation and recorded steps are still available."); }
      await onRefresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Refresh and try again.");
      // A saved login may have succeeded even if returning control failed.
      await onRefresh();
    } finally { setPending(null); pendingRef.current = false; }
  }

  const recovery = session.errorMessage ? browserRecovery(session.errorMessage) : null;
  return <section className="browser-session-panel-controls" aria-label={`Browser controls: ${session.action}`} aria-busy={Boolean(pending)}>
    <div className="browser-control-status"><Pill tone={state.tone}>{state.label}</Pill>{active ? <span>{state.hint}</span> : null}</div>
    {error ? <Note role="alert" tone="attention">{error} <button type="button" className="text-button" onClick={() => void onRefresh()}>Refresh state</button></Note> : null}
    {notice ? <Note role="status" tone="info">{notice}</Note> : null}
    {recovery ? <Note tone="attention"><strong>{recovery.title}</strong><p>{!active && /expired|auth|sign.in/i.test(session.errorMessage ?? "") ? "This browser has ended. Open the agent chat to start another attempt, then take control if the website asks you to sign in." : recovery.hint}</p><details><summary>Technical details</summary><p className="browser-error-detail">{recovery.detail}</p></details></Note> : null}
    <div className="browser-session-actions">
      {watchable ? <button ref={previewToggleRef} className="soft-button" type="button" aria-expanded={open} onClick={() => setOpen(!open)}><Eye aria-hidden="true" size={15} />{open ? "Hide preview" : "Watch browser"}</button> : null}
      {session.status === "running" || session.status === "paused" ? <button className="primary-button" type="button" disabled={Boolean(pending)} onClick={() => void control("takeover")}><Hand aria-hidden="true" size={15} />Take control / sign in</button> : null}
      {session.status === "running" ? <button className="soft-button" type="button" disabled={Boolean(pending)} onClick={() => void control("pause")}><Pause aria-hidden="true" size={15} />Pause</button> : null}
      {session.status === "takeover" || session.status === "paused" ? <button className="primary-button" type="button" disabled={Boolean(pending)} onClick={() => void control("resume", session.status === "takeover" && profile?.status === "needs_auth")}><Play aria-hidden="true" size={15} />{session.status === "takeover" ? "Done — return to agent" : "Resume browser"}</button> : null}
      {session.status === "awaiting_approval" ? <Link className="primary-button" href="/home?workspace=personal&review=approvals">Review request</Link> : null}
      {active ? <button className="text-button" type="button" disabled={Boolean(pending)} onClick={() => setConfirmEnd(true)}><Square aria-hidden="true" size={14} />End browser session</button> : null}
      {pending ? <span className="browser-pending" role="status"><LoaderCircle className="spin" aria-hidden="true" size={15} />{pending}</span> : null}
    </div>
    {session.status === "takeover" ? <div className="browser-signin-guide">
      <strong>1. Sign in here · 2. Return control · 3. Continue in chat if needed</strong>
      <p>{session.provider === "agent_browser" ? "Sign in in your own Chrome. Its browser profile manages your login." : session.profileId ? `Using saved login${profile ? ` “${profile.displayName}”` : ""}. Returning control marks it ready; the website may still ask you to sign in again later.` : "This is a temporary browser. Its login will not be kept for a future session. Choose Saved logins before starting next time to keep a login."} Enter passwords and verification codes in the website, not in chat.</p>
    </div> : null}
    {open && watchable ? <BrowserFloatingPreview title={session.action} domain={session.domain} src={session.liveViewReference!} status={pending ?? state.label} onClose={() => { setOpen(false); previewToggleRef.current?.focus(); }} message={error ? <span role="alert">{error}</span> : notice ? <span role="status">{notice}</span> : session.status === "takeover" ? <span>Sign in in the website, then return control to the agent.</span> : null} controls={<>
      {session.status === "running" || session.status === "paused" ? <button type="button" disabled={Boolean(pending)} onClick={() => void control("takeover")}><Hand size={14} aria-hidden="true" />Take control</button> : null}
      {session.status === "running" ? <button type="button" disabled={Boolean(pending)} onClick={() => void control("pause")}><Pause size={14} aria-hidden="true" />Pause</button> : null}
      {session.status === "takeover" || session.status === "paused" ? <button type="button" disabled={Boolean(pending)} onClick={() => void control("resume", session.status === "takeover" && profile?.status === "needs_auth")}><Play size={14} aria-hidden="true" />{session.status === "takeover" ? "Return to agent" : "Resume"}</button> : null}
      {active ? <button type="button" disabled={Boolean(pending)} onClick={() => setConfirmEnd(true)}><Square size={13} aria-hidden="true" />End session</button> : null}
    </>} /> : null}
    <div className="browser-result-link">{onContinue ? <button className="text-button" type="button" onClick={() => onContinue(`I’m ready to continue. Check browser session ${session.id} and continue the task if it is still available.`)}>Prepare a follow-up in this chat</button> : <Link className="text-button" href={browserChatHref(session.agentDefinitionId ?? null)}>Open {session.agentName} chat →</Link>}{active ? <span>Returning control does not restart an ended chat turn.</span> : null}</div>
    <Dialog.Root open={confirmEnd} onOpenChange={setConfirmEnd}><Dialog.Portal><Dialog.Overlay className="dialog-overlay" /><Dialog.Content className="dialog-content browser-confirm-dialog">
      <Dialog.Title>End this browser session?</Dialog.Title><Dialog.Description>The agent will lose access to this open browser. Your chat and recorded steps remain available. A temporary login will not carry into a new session.</Dialog.Description>
      <div className="browser-session-actions"><Dialog.Close asChild><button type="button" className="soft-button" disabled={Boolean(pending)}>Keep browsing</button></Dialog.Close><button type="button" className="primary-button" disabled={Boolean(pending)} onClick={() => void control("cancel")}>{pending ?? "End session"}</button></div>
      {error ? <p role="alert">{error}</p> : null}
      <Dialog.Close asChild><button aria-label="Close confirmation" className="icon-button browser-dialog-close" type="button"><X aria-hidden="true" size={18} /></button></Dialog.Close>
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  </section>;
}
