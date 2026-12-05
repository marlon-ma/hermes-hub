"use client";

import "../app/styles/rooms.css";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  LoaderCircle,
  ShieldAlert,
  Square,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "./workspace-experience.module.css";
import { SaadMascot } from "@/components/saad-mascot";
import type { OrgRoom, OrgRoomMessage } from "@/lib/hermes/org-rooms";

const POLL_INTERVAL_MS = 4_000;

function statusLabel(message: OrgRoomMessage) {
  if (message.status === "streaming") return "Writing…";
  if (message.status === "stopped") return "Stopped";
  if (message.status === "error") return message.errorText || "Failed";
  return null;
}

export function RoomChat({
  initialMessages,
  room,
}: {
  initialMessages: OrgRoomMessage[];
  room: OrgRoom;
}) {
  const [messages, setMessages] = useState(initialMessages);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const readRef = useRef<AbortController | null>(null);
  const optimisticRef = useRef<OrgRoomMessage | null>(null);
  const followTranscript = useRef(true);
  const mounted = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const lastContent = messages.at(-1)?.content ?? "";

  useEffect(() => {
    if (followTranscript.current) endRef.current?.scrollIntoView({ block: "end" });
  }, [lastContent, messages.length]);

  const refresh = useCallback(async (replacePending = false) => {
    if (!mounted.current) return;
    if (readRef.current && !replacePending) return;
    readRef.current?.abort();
    const controller = new AbortController();
    readRef.current = controller;
    setRefreshing(true);
    try {
      const response = await fetch(`/api/rooms/${encodeURIComponent(room.id)}`, {
        cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      });
      const body = await response.json().catch(() => null) as { messages?: OrgRoomMessage[]; error?: string } | null;
      if (!response.ok || !Array.isArray(body?.messages)) throw new Error(body?.error || "Room history could not be refreshed.");
      if (controller.signal.aborted) return;
      const pending = optimisticRef.current;
      setMessages(pending ? [...body.messages, pending] : body.messages);
      setReadError(null);
    } catch (error) {
      if (!controller.signal.aborted) setReadError(error instanceof Error ? error.message : "Room history could not be refreshed.");
    } finally {
      if (readRef.current === controller) {
        readRef.current = null;
        setRefreshing(false);
      }
    }
  }, [room.id]);

  // Everyone else's messages (and the assistant's streaming rows) arrive via
  // the room endpoint; poll it while the tab is visible.
  useEffect(() => {
    mounted.current = true;
    function poll() {
      if (document.visibilityState !== "visible") return;
      void refresh();
    }
    const kickoff = window.setTimeout(poll, 0);
    const interval = window.setInterval(poll, POLL_INTERVAL_MS);
    function onVisibility() {
      if (document.visibilityState === "visible") void poll();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mounted.current = false;
      readRef.current?.abort();
      readRef.current = null;
      window.clearTimeout(kickoff);
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  async function send() {
    const content = input.trim();
    if (!content || abortRef.current) return;
    setSendError(null);
    setInput("");
    const optimistic: OrgRoomMessage = {
      content,
      createdAt: new Date().toISOString(),
      errorText: null,
      id: `local-${Date.now()}`,
      model: null,
      role: "user",
      sensitiveDataDetected: false,
      status: "complete",
      updatedAt: new Date().toISOString(),
    };
    optimisticRef.current = optimistic;
    followTranscript.current = true;
    setMessages((current) => [...current, optimistic]);
    const controller = new AbortController();
    abortRef.current = controller;
    setSending(true);
    let accepted = false;
    try {
      const response = await fetch(`/api/rooms/${encodeURIComponent(room.id)}/messages`, {
        body: JSON.stringify({ content }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
        signal: controller.signal,
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
        throw new Error(payload?.error || "The message could not be sent.");
      }
      accepted = true;
      // The endpoint persists the user's message before returning response
      // headers. Replace the local row with a fresh, authoritative transcript.
      optimisticRef.current = null;
      void refresh(true);
      // Keep the request open for the whole turn: the route streams the reply
      // into the room transcript, and polling shows it live. Aborting (Stop)
      // marks the turn stopped server-side.
      await response.text();
    } catch (error) {
      if (!controller.signal.aborted && mounted.current) {
        setSendError(accepted ? "Your message was received, but the reply connection was interrupted. Refresh the conversation before sending again." : error instanceof Error ? error.message : "The message could not be sent.");
        if (!accepted) setInput((current) => current || content);
      }
    } finally {
      optimisticRef.current = null;
      abortRef.current = null;
      if (mounted.current) {
        setMessages((current) => current.filter((message) => message.id !== optimistic.id));
        setSending(false);
        void refresh(true);
      }
    }
  }

  function stop() {
    abortRef.current?.abort();
  }

  return (
    <div className="room-chat">
      <div className={styles.roomHeader}><Link aria-label="Back to rooms" className="icon-button" href="/rooms"><ArrowLeft size={17} /></Link><WorkspacePageHeader compact eyebrow="Ask Stack · Shared room" title={room.name} /></div>

      {readError ? <div className="room-send-error" role="alert">
        <p>{readError} Showing the last loaded conversation.</p>
        <button aria-label="Retry room refresh" className="ghost-button" disabled={refreshing} onClick={() => void refresh()} type="button">{refreshing ? "Retrying…" : "Retry"}</button>
      </div> : null}
      <div className="room-transcript" aria-label="Room messages" role="log" onScroll={(event) => {
        const node = event.currentTarget;
        followTranscript.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
      }}>
        {messages.map((message) => (
          <div className="room-message" data-role={message.role} key={message.id}>
            {message.role === "assistant" ? (
              <span className="room-message-avatar">
                <SaadMascot decorative size="mini" state="resting" />
              </span>
            ) : null}
            <div className="room-message-body">
              {message.role === "assistant" ? (
                <span className="room-message-name">
                  Ask Stack
                  {statusLabel(message) ? <em data-status={message.status}>{statusLabel(message)}</em> : null}
                </span>
              ) : null}
              <p>{message.content}</p>
              {message.sensitiveDataDetected ? (
                <span className="room-message-warning">
                  <ShieldAlert size={12} /> Possible sensitive info — this is visible to the whole company.
                </span>
              ) : null}
              {message.role === "assistant" && message.status === "error" && message.errorText ? (
                <span className="room-message-error"><AlertTriangle size={12} /> {message.errorText}</span>
              ) : null}
            </div>
          </div>
        ))}
        <div aria-hidden="true" ref={endRef} />
      </div>

      {sendError ? <p className="room-send-error" role="alert">{sendError}</p> : null}
      <form
        className="room-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <textarea
          aria-label={`Message ${room.name}`}
          disabled={sending}
          maxLength={20_000}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              void send();
            }
          }}
          placeholder={`Message ${room.name}`}
          rows={1}
          value={input}
        />
        {sending ? (
          <button aria-label="Stop generating" className="room-composer-send room-composer-stop" onClick={stop} type="button">
            <Square size={15} />
          </button>
        ) : (
          <button
            aria-label="Send"
            className="room-composer-send"
            disabled={!input.trim()}
            type="submit"
          >
            <ArrowUp size={18} />
          </button>
        )}
      </form>
      {sending ? (
        <p className="room-send-hint"><LoaderCircle aria-hidden="true" className="spin" size={12} /> Ask Stack is writing…</p>
      ) : (
        <p className="room-send-hint">Visible to everyone at Stack · Saad can make mistakes, check important things.</p>
      )}
    </div>
  );
}
