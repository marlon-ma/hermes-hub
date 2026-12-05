"use client";

import { GitBranch, LoaderCircle, ShieldCheck, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { SaadMascot } from "@/components/saad-mascot";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { Note } from "@/components/ui";
import type { SharedProjectSummary } from "@/lib/hermes/shared-projects";

type ProjectMessage = { content: string; id: string; role: "assistant" | "user" };

/** Shared transcripts are snapshots. Continuing creates a personal copy. */
export function SharedProjectView({ project, standalone = false }: { project: SharedProjectSummary; standalone?: boolean }) {
  // Keyed by project.id at every call site, so a different project remounts
  // rather than resetting state inside the effect — which is both what the
  // lint rule wants and simpler than a reset path nobody exercises.
  const [messages, setMessages] = useState<ProjectMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const [forking, setForking] = useState(false);
  const forkPending = useRef(false);
  const mounted = useRef(true);
  const [forkError, setForkError] = useState<string | null>(null);
  const router = useRouter();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function fork() {
    if (forkPending.current) return;
    forkPending.current = true;
    setForking(true);
    setForkError(null);
    try {
      const response = await fetch(`/api/hermes/projects/${encodeURIComponent(project.id)}/fork`, {
        method: "POST",
      });
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(body?.error || "This project could not be forked.");
      if (typeof body?.conversationId !== "string" || !body.conversationId.trim()) {
        throw new Error("The new conversation was not returned. Try again.");
      }
      if (!mounted.current) return;
      router.push(`/home?workspace=personal&conversation=${encodeURIComponent(body.conversationId)}`);
    } catch (loadError) {
      if (!mounted.current) return;
      setForkError(loadError instanceof Error ? loadError.message : "This project could not be forked.");
      forkPending.current = false;
      setForking(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/hermes/projects/${encodeURIComponent(project.id)}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => undefined);
        if (!response.ok) throw new Error(body?.error || "This project is not available.");
        if (!Array.isArray(body?.messages)) throw new Error("The shared transcript could not be loaded. Try again.");
        if (!controller.signal.aborted) setMessages(body.messages);
      })
      .catch((loadError: unknown) => {
        if (!controller.signal.aborted) {
          setError(loadError instanceof Error ? loadError.message : "This project is not available.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => { controller.abort(); };
  }, [project.id, readAttempt]);

  return (
    <div className="shared-project-view" data-standalone={standalone ? "true" : undefined}>
      <WorkspacePageHeader
        eyebrow="Shared project"
        title={project.title}
        compact={!standalone}
        headingLevel={standalone ? 1 : 2}
        description={<span className="shared-project-byline">
            <Users aria-hidden="true" size={13} />
            Shared by {project.ownerLabel} · {project.messageCount} messages
          </span>}
        actions={project.redactionApplied ? (
          <span className="status-pill">
            <ShieldCheck aria-hidden="true" size={13} /> Secrets redacted
          </span>
        ) : project.sensitiveDataDetected ? (
          <span className="status-pill" data-tone="attention">
            Shared as written
          </span>
        ) : null}
      />

      <div className="shared-project-transcript workspace-panel">
        {loading ? (
          <p className="shared-project-loading" role="status">
            <LoaderCircle aria-hidden="true" className="spin" size={15} /> Loading the transcript…
          </p>
        ) : error ? (
          <div className="conversation-error" role="alert">
            <p>{error}</p>
            <button className="secondary-button" type="button" onClick={() => {
              setLoading(true);
              setError(null);
              setReadAttempt((current) => current + 1);
            }}>Retry transcript</button>
          </div>
        ) : !messages.length ? (
          <p className="shared-project-loading">This shared snapshot has no messages.</p>
        ) : (
          messages.map((message) => (
            <div className="chat-message" data-role={message.role} key={message.id}>
              {message.role === "assistant" ? (
                <div className="message-header">
                  <span className="message-avatar">
                    <SaadMascot decorative size="mini" state="resting" />
                  </span>
                  <span className="message-name">Saad</span>
                </div>
              ) : null}
              {message.role === "assistant" ? (
                <div className="message-body"><ChatMarkdown content={message.content} /></div>
              ) : (
                <div className="message-bubble"><p>{message.content}</p></div>
              )}
            </div>
          ))
        )}
      </div>

      {!loading && !error ? (
        <div className="shared-project-actions">
          <button className="primary-button" disabled={forking} onClick={() => void fork()} type="button">
            {forking ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <GitBranch aria-hidden="true" size={15} />}
            {forking ? "Forking into your Saad…" : "Continue in your Saad"}
          </button>
          <span className="shared-project-fork-note">
            Copies the transcript into a new conversation in your own runtime.
          </span>
        </div>
      ) : null}
      {forkError ? <p className="conversation-error" role="alert">{forkError}</p> : null}

      <Note className="shared-project-foot">
        A copy, taken when it was shared. It does not update here — continuing
        forks it into your own Saad, and the fork is yours.
      </Note>
    </div>
  );
}
