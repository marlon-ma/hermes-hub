"use client";

import dynamic from "next/dynamic";
import { LoaderCircle } from "lucide-react";
import { CompanyBrainSearchCard } from "./company-brain-search-card";
import { SubagentCard } from "./subagent-card";
import type { ChatUiPart } from "@/lib/hermes/chat-ui-parts";
import type { ChatUiIntent } from "@/lib/hermes/chat-ui-intent";
import { ReferencedApprovalCard } from "@/components/inline-approval-card";

const A2UiChatSurface = dynamic(
  () => import("./a2ui-chat-surface").then((module) => module.A2UiChatSurface),
  {
    loading: () => (
      <div className="chat-ui-diagnostic" role="status">
        <LoaderCircle aria-hidden="true" className="spin" size={15} /> Loading interactive result…
      </div>
    ),
    ssr: false,
  },
);


const McpAppSurface = dynamic(
  () => import("./mcp-app-surface").then((module) => module.McpAppSurface),
  {
    loading: () => (
      <div className="chat-ui-diagnostic" role="status">
        <LoaderCircle aria-hidden="true" className="spin" size={15} /> Loading MCP App…
      </div>
    ),
    ssr: false,
  },
);

export type ChatUiRendererProps = {
  onDisplayMode?: (mode: "inline" | "fullscreen" | "pip") => "inline" | "fullscreen" | "pip";
  onIntent?: (input: ChatUiIntent) => void;
  part: ChatUiPart;
};

export function ChatUiRenderer({ onDisplayMode, onIntent, part }: ChatUiRendererProps) {
  switch (part.kind) {
    case "approval":
      return <ReferencedApprovalCard key={part.reference} reference={part.reference} onIntent={onIntent} />;
    case "company-brain-search":
      return <CompanyBrainSearchCard part={part} />;
    case "a2ui":
      return <A2UiChatSurface onIntent={onIntent} part={part} />;
    case "mcp-app":
      return <McpAppSurface onDisplayMode={onDisplayMode} onIntent={onIntent} part={part} />;
    case "subagent":
      return <SubagentCard part={part} />;
  }
}
