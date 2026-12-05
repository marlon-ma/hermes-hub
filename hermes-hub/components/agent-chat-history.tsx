"use client";

import { MessageSquareText, Plus } from "lucide-react";
import { relativeTime } from "@/lib/format-time";
import type { AgentChatSession } from "@/lib/hermes/agent-chat-sessions";
import { Tile, TileList } from "@/components/ui";

/**
 * The conversations an agent surface has had, above the conversation itself.
 *
 * Agent setup is a conversation like any other — people leave it half-finished,
 * check something else, and come back. This is how they get back to it, and how
 * they say "no, a new one" when the surface has resumed the wrong thread.
 *
 * Rendered as a wrapping strip of compact tiles in a well (TileList
 * direction="row"); the open conversation carries the selected tone.
 */
export function AgentChatHistory({
  activeConversationId,
  conversations,
  newLabel,
  onSelect,
  onStartNew,
}: {
  activeConversationId: string;
  conversations: AgentChatSession[];
  newLabel: string;
  onSelect: (conversationId: string) => void;
  onStartNew: () => void;
}) {
  const isNewConversation = !conversations.some(
    (conversation) => conversation.conversationId === activeConversationId,
  );

  return (
    <nav aria-label="Previous conversations" className="agent-chat-history">
      <TileList direction="row" well>
        <Tile
          className="agent-chat-history-item agent-chat-history-new"
          data-active={isNewConversation}
          leading={<Plus aria-hidden="true" size={13} />}
          leadingTone="bare"
          onClick={onStartNew}
          selected={isNewConversation}
          size="sm"
          title={newLabel}
        />

        {conversations.map((conversation, index) => {
          const active = conversation.conversationId === activeConversationId;
          return (
            <Tile
              aria-current={active}
              className="agent-chat-history-item"
              data-active={active}
              index={index}
              key={conversation.conversationId}
              leading={<MessageSquareText aria-hidden="true" size={13} />}
              leadingTone="bare"
              onClick={() => onSelect(conversation.conversationId)}
              selected={active}
              size="sm"
              title={<span>{conversation.title}</span>}
              trailing={<small>{relativeTime(conversation.updatedAt)}</small>}
            />
          );
        })}
      </TileList>
    </nav>
  );
}
