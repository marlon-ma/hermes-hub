"use client";

import { Maximize2, Minimize2, PictureInPicture2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ChatUiPart, ChatUiPresentation as Presentation } from "@/lib/hermes/chat-ui-parts";
import {
  initialChatUiPresentation,
  resolveChatUiPresentation,
} from "@/lib/hermes/chat-ui-presentation";
import { ChatUiRenderer } from "./chat-ui-renderer";
import type { ChatUiIntent } from "@/lib/hermes/chat-ui-intent";

type McpDisplayMode = "inline" | "fullscreen" | "pip";

/** One stable subtree for every mode. Fullscreen and picture-in-picture are
 *  CSS repositionings of the same element, so switching never remounts the
 *  renderer — an MCP App iframe keeps its state and an A2UI form keeps its
 *  values. */
export function ChatUiPresentation({
  onIntent,
  part,
}: {
  onIntent?: (input: ChatUiIntent) => void;
  part: ChatUiPart;
}) {
  const [mode, setMode] = useState<Presentation>(initialChatUiPresentation);
  const lastTriggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const expanded = mode === "fullscreen" || mode === "pip";

  function choose(next: Presentation, userInitiated = true) {
    setMode((current) => resolveChatUiPresentation(current, next, userInitiated));
  }

  function close() {
    choose("inline");
    requestAnimationFrame(() => lastTriggerRef.current?.focus());
  }

  useEffect(() => {
    if (!expanded) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMode("inline");
      requestAnimationFrame(() => lastTriggerRef.current?.focus());
    }
    document.addEventListener("keydown", onKeyDown);
    requestAnimationFrame(() => closeRef.current?.focus());
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  useEffect(() => {
    if (mode !== "fullscreen") return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [mode]);

  // Apps may ask for a mode, but only a person's gesture can escalate.
  function handleAppDisplayMode(next: McpDisplayMode): McpDisplayMode {
    const resolved = resolveChatUiPresentation(mode, next, false);
    return resolved === "fullscreen" || resolved === "pip" ? resolved : "inline";
  }

  const label = part.title || (
    part.kind === "approval" ? "Action confirmation" : part.kind === "a2ui" ? "Interactive result" : part.kind === "mcp-app" ? "MCP App" : "Company Brain"
  );

  return (
    <div
      aria-label={expanded ? label : undefined}
      aria-modal={mode === "fullscreen" ? true : undefined}
      className="chat-ui-presentation"
      data-mode={mode}
      role={expanded ? "dialog" : undefined}
    >
      {expanded ? (
        <header className="chat-ui-expanded-header">
          <strong>{label}</strong>
          <button
            aria-label={mode === "fullscreen" ? "Close fullscreen result" : "Return result inline"}
            className="chat-ui-icon-button"
            onClick={close}
            ref={closeRef}
            type="button"
          >
            {mode === "fullscreen" ? <X aria-hidden="true" size={18} /> : <Minimize2 aria-hidden="true" size={16} />}
          </button>
        </header>
      ) : part.kind === "approval" ? null : (
        <div aria-label="Result display options" className="chat-ui-display-actions">
          <button
            aria-label="Open result fullscreen"
            className="chat-ui-icon-button"
            onClick={() => choose("fullscreen")}
            ref={lastTriggerRef}
            title="Open fullscreen"
            type="button"
          ><Maximize2 aria-hidden="true" size={14} /></button>
          <button
            aria-label="Open result in picture in picture"
            className="chat-ui-icon-button"
            onClick={() => choose("pip")}
            title="Keep open"
            type="button"
          ><PictureInPicture2 aria-hidden="true" size={15} /></button>
        </div>
      )}
      <div className="chat-ui-presentation-body">
        <ChatUiRenderer onDisplayMode={handleAppDisplayMode} onIntent={onIntent} part={part} />
      </div>
    </div>
  );
}
