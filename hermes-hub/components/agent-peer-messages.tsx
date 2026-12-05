"use client";

import { WorkspacePageHeader } from "@/components/workspace-page";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type CSSProperties, useTransition } from "react";
import { ArrowDownLeft, ArrowUpRight, LoaderCircle, MessagesSquare, RotateCcw } from "lucide-react";
import { AgentPageNav } from "@/components/agent-page-nav";
import { AgentTabFeedback } from "@/components/agent-tab-feedback";
import { EmptyState, Note, Panel } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { agentMessageState } from "@/lib/agent-message-state";
import type { AgentPeerMessage } from "@/lib/hermes/agent-messages";

export function AgentPeerMessages({ agentId, name, messages, failure = null }: { agentId: string; name: string; messages: AgentPeerMessage[]; failure?: string | null }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const pending = messages.some((message) => agentMessageState(message.status).pending);
  const refresh = () => { if (!refreshing) startTransition(() => router.refresh()); };
  useAdaptivePoll(() => { if (pending) refresh(); }, { active: pending, activeMs: 5_000, idleMs: 30_000 });
  return (
    <div className="page workspace-page">
      <WorkspacePageHeader eyebrow={<>Messages</>} title={<>What {name} said to other agents</>} description={<>Requests and replies between your agents. Only you can see these exchanges.</>} actions={<button className="secondary-button" disabled={refreshing} onClick={refresh} type="button"><RotateCcw size={14} /> {refreshing ? "Refreshing…" : "Refresh messages"}</button>} />
      <AgentPageNav agentId={agentId} active="messages" />
      {failure ? <AgentTabFeedback title="Messages unavailable" message={failure} /> : messages.length === 0 ? (
        <EmptyState
          className="agent-messages-empty"
          tone="raised"
          icon={<MessagesSquare aria-hidden="true" size={20} />}
          titleAs="h2"
          title="No messages yet"
          description={<>When {name} asks another agent for help, or another agent asks it, the exchange appears here.</>}
          actions={<Link className="secondary-button" href={`/agents/${agentId}`}>Open chat</Link>}
        />
      ) : (
        <ol className="agent-messages" aria-label={`Messages exchanged by ${name}`}>
          {messages.map((message, index) => (
            <Panel as="li" pad="md" className="agent-message ui-rise" data-status={message.status} key={message.id} style={{ "--i": Math.min(index, 12) } as CSSProperties}>
              <header className="agent-message-head">
                <span className="agent-message-direction" data-direction={message.direction}>
                  {message.direction === "sent"
                    ? <ArrowUpRight aria-hidden="true" size={14} />
                    : <ArrowDownLeft aria-hidden="true" size={14} />}
                </span>
                <span className="agent-message-parties">
                  {message.direction === "sent" ? <>{name} → </> : null}
                  {message.counterpartAgentId
                    ? <Link href={`/agents/${message.counterpartAgentId}`}>{message.counterpartName}</Link>
                    : <span>{message.counterpartName}</span>}
                  {message.direction === "received" ? <> → {name}</> : null}
                </span>
                <time className="agent-message-time" dateTime={message.createdAt}>
                  {new Date(message.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
                </time>
              </header>
              <p className="agent-message-body">{message.body}</p>
              {message.status === "succeeded" ? (
                message.reply
                  ? <blockquote className="agent-message-reply"><span className="ui-eyebrow" data-tone="muted">Reply</span>{message.reply}</blockquote>
                  : <p className="small muted" role="status">{agentMessageState(message.status).label}</p>
              ) : message.status === "failed" ? (
                <Note tone="attention" className="agent-message-failed" role="status">
                  Not delivered{message.errorMessage ? `: ${message.errorMessage}` : "."}
                </Note>
              ) : (
                <p className="agent-message-pending" role="status">
                  <LoaderCircle aria-hidden="true" className="spin" size={13} />
                  {agentMessageState(message.status).label}
                </p>
              )}
            </Panel>
          ))}
        </ol>
      )}
    </div>
  );
}
