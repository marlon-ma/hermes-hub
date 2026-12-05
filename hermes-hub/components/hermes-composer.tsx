"use client";

// Styles for the sweep additions (drop overlay, voice buttons, reasoning
// disclosure…). Imported here too so agent surfaces that mount the composer
// without ChatHub still carry them.
import "../app/styles/chat-sweep.css";
import { AlertTriangle, ArrowDown, ArrowUp, Check, Cloud, Copy, ListChecks, LoaderCircle, Mic, Navigation, Paperclip, Pencil, RotateCcw, Square, Target, Terminal, Volume2, VolumeX, X } from "lucide-react";
import Image from "next/image";
import { useRouter, useSearchParams } from "next/navigation";
import { ChangeEvent, DragEvent, FormEvent, KeyboardEvent, ClipboardEvent as ReactClipboardEvent, type CSSProperties, type MutableRefObject, memo, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ChatDraftSave } from "@/lib/chat-draft-save";
import { approvalContinuation, isApprovalContinuationMessage } from "@/lib/hermes/approval-continuation";
import { ConversationApprovals } from "@/components/conversation-approvals";
import { stallState } from "@/lib/chat-stall";
import { ChatMarkdown } from "@/components/chat-markdown";
import { ChatUiPartList } from "@/components/chat-ui/chat-ui-part-list";
import { SaadMascot } from "@/components/saad-mascot";
import type { ChatModelOption } from "@/lib/hermes/chat-model-options";
import { claimConversation, openChatChannel, type ChatChannel } from "@/lib/chat-broadcast";
import { consumeRuntimeSse, type RuntimeSseEvent } from "@/lib/hermes/runtime-sse";
import { isRuntimeReplyTerminal, runtimeFailureMessage } from "@/lib/hermes/runtime-event";
import { ChatTurnOwner } from "@/lib/hermes/chat-turn-owner";
import type { ChatUiPart } from "@/lib/hermes/chat-ui-parts";
import { failStreamingChatUiParts, reduceChatUiRuntimeEvent } from "@/lib/hermes/chat-ui-runtime";
import { chatUiBrowserStorage, readChatUiConversation, writeChatUiParts } from "@/lib/hermes/chat-ui-storage";
import { buildChatUiIntentPrompt } from "@/lib/hermes/chat-ui-intent";
import { humanizeTool, sourcesConsulted } from "@/lib/hermes/tool-presentation";
import { initialRuntimeProgress, reduceRuntimeProgress, runtimeProgressLabel, type RuntimeToolCall } from "@/lib/hermes/runtime-progress";
import { BrowserLiveDock } from "@/components/browser-live-dock";
import {
  clearLegacyUnscopedChatStorage,
  createPendingChatCommand,
  deletePendingChatCommand,
  pendingChatCommandScopeKey,
  persistPendingChatCommand,
  readPendingChatCommand,
  readPendingChatCommandForScope,
  type PendingChatCommand,
} from "@/lib/hermes/pending-chat-command";
import {
  acknowledgementSucceeded,
  classifyChatCommandStatus,
  classifyStopResponse,
  isClientChatCommandId,
  parseChatCommandStatus,
  type ChatCommandResolution,
} from "@/lib/hermes/chat-command-status";
import {
  canSpeakReplies,
  getSpeechRecognition,
  speakMarkdown,
  stopSpeaking,
  type MinimalSpeechRecognition,
} from "@/lib/speech";

export type ToolEvent = RuntimeToolCall;

export type ChatMessage = {
  attachments?: ChatAttachment[];
  content: string;
  /** Stable idempotency key for this assistant turn. An errored turn keeps the
   * same key when Retry reattaches, so a dropped connection cannot duplicate
   * an external tool side effect. */
  commandId?: string;
  /** The execution contract is part of the command identity and must survive
   * a transport retry unchanged. */
  goalMode?: boolean;
  id: string;
  role: "assistant" | "user";
  /**
   * How a completed assistant turn ended. Absent means a normal reply. `error`
   * means the turn failed — the content is whatever streamed before the failure,
   * and the failure itself is shown as a separate strip, never as Saad's words,
   * so an infrastructure error can neither be mistaken for a reply nor published
   * to the Company Brain. `stopped` means the reader was aborted from the UI.
   */
  state?: "admission-unknown" | "blocked" | "error" | "result-unavailable" | "resolved" | "stopped" | "uncertain";
  errorText?: string;
  /** Confirmed by a runtime cancellation event or Stop ACK, never by silence. */
  executorStopped?: boolean;
  /** Tool activity accumulated during this turn. In-memory only — the runtime
   * transcript never returns tool events, so reloaded conversations show none. */
  toolEvents?: ToolEvent[];
  /** Trusted, client-rendered surfaces attached to this turn. Settled surfaces
   * are cached in the browser under the runtime's durable assistant id. */
  uiParts?: ChatUiPart[];
  /** Runtime SessionDB id used to reattach browser-local UI parts after a
   * reload. Kept separate from the optimistic client bubble id. */
  runtimeMessageId?: string;
  /** Wall-clock the turn ended, used to measure the last tool's elapsed time. */
  toolsEndedAt?: number;
  /** Reasoning text the runtime streamed for this turn (`tool.progress` events
   * with tool_name "_thinking"). In-memory only, like toolEvents. */
  reasoning?: string;
  /** This user message was re-sent by "Try again" — labelled in the transcript
   * so the repeat reads as deliberate, not as a duplicated question. */
  retry?: boolean;
  /** Exact model selection used to build this command. Also retained in the
   * durable pending envelope so reload recovery never changes the request. */
  requestModel?: { id: string; provider?: string } | null;
};

export type ChatAttachment = {
  dataUrl: string;
  id: string;
  kind: "image";
  mimeType: string;
  name: string;
  size: number;
};

export type RuntimeState = "checking" | "connected" | "disconnected";
export type WorkspaceMode = "company" | "personal";

type RuntimeEventPayload = {
  [key: string]: unknown;
  content?: string;
  delta?: string;
  message?: string;
  persisted_message_id?: string | number;
  /** Pinned against the live api_server (hermes-agent:1be70d6): tool lifecycle
   * events carry `tool_name`; `tool` is accepted too in case another build
   * names the field differently. `ts` is the server wall-clock (epoch seconds)
   * stamped on every event — the only duration signal on the wire, because the
   * producer's duration/is_error kwargs are dropped before the SSE. */
  tool?: string;
  tool_name?: string;
  ts?: number;
};

type RuntimeEvent = RuntimeSseEvent<RuntimeEventPayload>;

/** Imperative surface the ChatHub's keyboard shortcuts drive. Populated by the
 *  composer on mount via `composerApiRef`; null while unmounted. */
export type HermesComposerHandle = {
  focusInput: () => void;
  /** Aborts the in-flight turn. Returns true when there was one to stop. */
  stop: () => boolean;
};

type HermesComposerProps = {
  /** Focus the input on mount — the chat surface passes this so New Chat and
   * conversation switches land with the caret ready (the composer remounts
   * per conversation via key). Agent surfaces omit it to avoid stealing focus. */
  autoFocusInput?: boolean;
  composerApiRef?: MutableRefObject<HermesComposerHandle | null>;
  conversationId: string;
  /**
   * Names the runtime session when this conversation is created. Without it the
   * session is titled from its first message, which reads as "/create-agent" on
   * surfaces that open themselves with an instruction to Hermes.
   */
  conversationTitle?: string;
  emptyTitle?: string;
  firstName?: string;
  /**
   * Sent once, on mount, before the person types anything. Used by the Agent
   * setup page to open the conversation with the skill invocation so Hermes —
   * not a hardcoded form — asks the first question. Skipped when the
   * conversation already has a transcript: that one has been opened before.
   */
  initialPrompt?: string;
  initialMessages?: ChatMessage[];
  /**
   * Fires once a reply has genuinely landed — from a live turn's `finally`
   * (only when it neither stopped nor errored) and from the resume-on-reopen
   * path (only when an answer was found). A stopped or errored turn does not
   * fire this: callers using it to gate a "first reply" celebration get one
   * for free instead of celebrating a failure.
   */
  onAssistantTurnEnd?: (conversationId: string) => void;
  /** The tool the running turn is using right now, null between tools and
   *  when the turn ends. Surfaces that stage the agent (the office desk)
   *  mirror it. */
  onActiveToolChange?: (tool: string | null) => void;
  /** The reply text that landed when a turn ends successfully — same bar as
   *  onAssistantTurnEnd — for surfaces that show a preview of it. */
  onReplyPreview?: (text: string, conversationId: string) => void;
  /** Fires when the persisted draft for this conversation appears or clears, so
   * the sidebar can show a "Draft" marker without re-reading localStorage. */
  onDraftChange?: (conversationId: string, hasDraft: boolean) => void;
  onConversationActivity?: (input: {
    conversationId: string;
    title: string;
    workspaceMode: WorkspaceMode;
  }) => void;
  onMessagesChange?: (conversationId: string, messages: ChatMessage[]) => void;
  onRunningChange?: (running: boolean, conversationId: string, observerId: string) => void;
  onRuntimeStateChange?: (state: RuntimeState) => void;
  placeholder?: string;
  /** Opaque, server-derived organization+user namespace for browser recovery. */
  recoveryPrincipal: string;
  /** The header switcher's choice for this conversation; null = runtime default. */
  selectedModel?: ChatModelOption | null;
  /**
   * Wait for an answer that is still being written when a restored transcript
   * ends on the person's own message. The runtime keeps working after the page
   * navigates away, so the reply lands in the session either way — this is what
   * brings it back to the surface someone returns to.
   */
  resumeIncompleteTurn?: boolean;
  suggestions?: string[];
  workspaceMode: WorkspaceMode;
  /** Route turns to this agent's own profile instead of the workspace default
   *  (My Saad). The conversation then lives in the agent's session store. */
  agentId?: string;
  browserAgentId?: string;
};

const SUGGESTIONS = [
  "Summarize my unread email",
  "Draft a Slack update",
  "What's on my calendar?",
  "Help me write a follow-up",
];

const COMPOSER_MAX_HEIGHT = 240;
const RESUME_POLL_INTERVAL_MS = 2_500;
// Exponential backoff up to this cap — a resume can wait up to 5 minutes, and
// polling that whole window every 2.5s is needless load once the first
// minute has passed without an answer.
const RESUME_POLL_MAX_INTERVAL_MS = 15_000;
/** A build-an-agent turn can spend minutes in tool calls, so this waits as long
 *  as a run itself is allowed to take rather than giving up first. */
const RESUME_POLL_TIMEOUT_MS = 300_000;

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

/** The run clock next to the status label — "47s", then "1m16s", the same
 *  cadence the Slack status line ticks at. */
function formatRunClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return whole < 60 ? `${whole}s` : `${Math.floor(whole / 60)}m${whole % 60}s`;
}

// Drafts live in an account+organization namespace in localStorage.
// with an LRU order list so a heavy user can't accumulate unbounded keys.
const DRAFT_PREFIX = "hermes-draft:";
const DRAFT_ORDER_PREFIX = "hermes-draft-order:";
const DRAFT_LIMIT = 50;

export function draftKeyFor(
  recoveryPrincipal: string,
  workspaceMode: WorkspaceMode,
  conversationId: string,
): string {
  return `${DRAFT_PREFIX}${recoveryPrincipal}:${workspaceMode}:${conversationId}`;
}

function draftOrderKeyFor(recoveryPrincipal: string): string {
  return `${DRAFT_ORDER_PREFIX}${recoveryPrincipal}`;
}

function readDraftOrder(orderKey: string): string[] {
  try {
    const raw = window.localStorage.getItem(orderKey);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function persistDraft(recoveryPrincipal: string, key: string, value: string) {
  try {
    const orderKey = draftOrderKeyFor(recoveryPrincipal);
    const order = readDraftOrder(orderKey).filter((entry) => entry !== key);
    if (value.trim().length === 0) {
      window.localStorage.removeItem(key);
      window.localStorage.setItem(orderKey, JSON.stringify(order));
      return;
    }
    window.localStorage.setItem(key, value);
    order.push(key);
    while (order.length > DRAFT_LIMIT) {
      const evicted = order.shift();
      if (evicted) window.localStorage.removeItem(evicted);
    }
    window.localStorage.setItem(orderKey, JSON.stringify(order));
  } catch {
    // localStorage throws in private mode or when full; drafts are best-effort.
  }
}

/** Pre-seed the draft for a conversation that is about to be opened, so the
 *  composer hydrates it on mount ("Start a chat about it" from rail search). */
export function seedDraft(
  recoveryPrincipal: string,
  workspaceMode: WorkspaceMode,
  conversationId: string,
  value: string,
) {
  persistDraft(recoveryPrincipal, draftKeyFor(recoveryPrincipal, workspaceMode, conversationId), value);
}

function errorMessage(value: unknown) {
  if (value && typeof value === "object" && "error" in value && typeof value.error === "string") {
    return value.error;
  }
  return "Saad is unavailable right now.";
}

class ChatPostError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly state?: string,
    readonly blockingCommandId?: string,
  ) {
    super(message);
    this.name = "ChatPostError";
  }
}

type ReconciledCommand = ChatCommandResolution;

/** Module-scope so the component body stays pure (the lint gate flags the
 *  impure builtin inside component-scope functions). */
function nowMillis(): number {
  return Date.now();
}

function activeCommandStorageKey(
  recoveryPrincipal: string,
  workspaceMode: WorkspaceMode,
  conversationId: string,
  agentId?: string,
) {
  return `hermes-active-command:${recoveryPrincipal}:${workspaceMode}:${agentId ?? "workspace"}:${conversationId}`;
}

function safeStorageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeStorageRemoveIfEqual(key: string, expected: string): void {
  try {
    if (window.localStorage.getItem(key) === expected) window.localStorage.removeItem(key);
  } catch {
    // Storage is a recovery hint. The in-memory command owner remains the
    // source of truth when private browsing or quota policy rejects access.
  }
}

function removeDurableCommand(storageKey: string, commandId: string): void {
  safeStorageRemoveIfEqual(storageKey, commandId);
  // A failed delete is safe: the next mount will reconcile the still-present
  // envelope against the authoritative ledger and attempt the cleanup again.
  void deletePendingChatCommand(commandId);
}

function chatCommandUrl(input: {
  agentId?: string;
  commandId: string;
  conversationId: string;
  recoveryPrincipal: string;
  workspaceMode: WorkspaceMode;
}) {
  const query = new URLSearchParams({
    conversation: input.conversationId,
    principal: input.recoveryPrincipal,
    workspace: input.workspaceMode,
  });
  if (input.agentId) query.set("agent", input.agentId);
  return `/api/hermes/chat/${encodeURIComponent(input.commandId)}?${query}`;
}

function goalStatus(content: string): "blocked" | "complete" | null {
  const lastLine = content.trimEnd().split("\n").at(-1)?.trim() ?? "";
  const match = /^HERMES_GOAL_STATUS:\s*(complete|blocked)$/i.exec(lastLine);
  return match ? (match[1].toLowerCase() as "blocked" | "complete") : null;
}

function withoutGoalStatus(content: string): string {
  return goalStatus(content) ? content.trimEnd().split("\n").slice(0, -1).join("\n").trimEnd() : content;
}

function stopCommandRequest(input: {
  agentId?: string;
  commandId: string;
  conversationId: string;
  recoveryPrincipal: string;
  workspaceMode: WorkspaceMode;
}, signal: AbortSignal) {
  return fetch(chatCommandUrl(input), {
    keepalive: true,
    method: "DELETE",
    signal,
  });
}

function steerCommandRequest(input: {
  agentId?: string;
  commandId: string;
  conversationId: string;
  recoveryPrincipal: string;
  workspaceMode: WorkspaceMode;
}, text: string) {
  return fetch(chatCommandUrl(input), {
    body: JSON.stringify({ text }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
}

function acknowledgeCommandRequest(input: {
  action?: "acknowledge_result_unavailable" | "acknowledge_uncertain";
  agentId?: string;
  commandId: string;
  conversationId: string;
  recoveryPrincipal: string;
  workspaceMode: WorkspaceMode;
}) {
  return fetch(chatCommandUrl(input), {
    body: JSON.stringify({ action: input.action ?? "acknowledge_uncertain" }),
    headers: { "Content-Type": "application/json" },
    method: "PATCH",
  });
}

function abortableDelay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timeout = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    function abort() {
      window.clearTimeout(timeout);
      reject(new DOMException("Aborted", "AbortError"));
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Image could not be read."));
    reader.onerror = () => reject(new Error("Image could not be read."));
    reader.readAsDataURL(file);
  });
}

function connectedLabel(mode: WorkspaceMode) {
  return `${mode === "company" ? "Ask Stack" : "My Saad"} · Runtime protected`;
}

function ToolTimeline({ events, endedAt }: { events: ToolEvent[]; endedAt?: number }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="tool-timeline">
      <button
        aria-expanded={expanded}
        className="tool-timeline-toggle"
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        {events.length} runtime {events.length === 1 ? "tool" : "tools"} · {events.filter((event) => event.durationMs !== undefined).length} finished
        <span aria-hidden="true" className="tool-timeline-caret" data-open={expanded}>▸</span>
      </button>
      {expanded ? (
        <ol className="tool-timeline-list">
          {events.map((event, index) => {
            // Prefer the duration measured from the runtime's own tool.started
            // → tool.completed timestamps; fall back to the old next-start
            // heuristic for events that never saw a completion (stopped turns,
            // older runtimes).
            const finishedAt = events[index + 1]?.startedAt ?? endedAt;
            const elapsed = typeof event.durationMs === "number"
              ? formatElapsed(event.durationMs)
              : typeof finishedAt === "number"
                ? formatElapsed(finishedAt - event.startedAt)
                : null;
            return (
              <li data-failed={event.failed ? "true" : undefined} key={event.id ?? `${event.startedAt}-${index}`}>
                <span>{event.label ?? humanizeTool(event.name)}</span>
                {event.failed ? <em>failed{elapsed ? ` · ${elapsed}` : ""}</em> : elapsed ? <em>{elapsed}</em> : null}
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

/** The runtime's reasoning stream ("_thinking" tool.progress events), behind a
 *  subtle disclosure. Collapsed by default: thoughts are context, not the
 *  reply, and must never read as Saad's words. In-memory only. */
function ReasoningDisclosure({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="reasoning-disclosure">
      <button
        aria-expanded={expanded}
        className="reasoning-toggle"
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        Thoughts
        <span aria-hidden="true" className="tool-timeline-caret" data-open={expanded}>▸</span>
      </button>
      {expanded ? <div className="reasoning-body">{text}</div> : null}
    </div>
  );
}

function CopyMessageButton({ content }: { content: string }) {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timeoutRef.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      toast.success("Copied to clipboard");
      clearTimeout(timeoutRef.current);
      timeoutRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Couldn't copy — try selecting the text instead.");
    }
  }

  return (
    <button aria-label={copied ? "Copied" : "Copy message"} className="message-action-button" onClick={copy} type="button">
      {copied ? <Check aria-hidden="true" size={13} /> : <Copy aria-hidden="true" size={13} />}
      Copy
    </button>
  );
}

/**
 * Promote a reply into durable work.
 *
 * The explicit half of dispatch: instead of guessing which turns are tasks,
 * the person says so. The card is created under their own name on their
 * default board, and the card body keeps the text and a pointer back here.
 */
function MakeTaskButton({ content, conversationId }: { content: string; conversationId: string }) {
  const [pending, setPending] = useState(false);
  const router = useRouter();

  async function makeTask() {
    if (pending) return;
    setPending(true);
    try {
      const response = await fetch("/api/tasks/from-message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, conversationId }),
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string; title?: string };
      if (!response.ok) {
        toast.error(data.error || "That could not be queued as a task.");
        return;
      }
      toast.success(data.title ? `Queued: ${data.title}` : "Queued on your board.", {
        action: { label: "Open Tasks", onClick: () => router.push("/tasks") },
      });
    } catch {
      toast.error("That could not be queued as a task.");
    } finally {
      setPending(false);
    }
  }

  return (
    <button
      className="message-action-button"
      disabled={pending}
      onClick={makeTask}
      title="Create a card for this on your board"
      type="button"
    >
      {pending
        ? <LoaderCircle aria-hidden="true" className="spin" size={13} />
        : <ListChecks aria-hidden="true" size={13} />}
      Make it a task
    </button>
  );
}

type MessageRowHandlers = {
  acknowledgeUnavailable: (message: ChatMessage) => void;
  acknowledgeUncertain: (message: ChatMessage) => void;
  editMessage: (message: ChatMessage) => void;
  onChatUiIntent: (value: unknown) => void;
  recheckCommand: (message: ChatMessage) => void;
  retry: (erroredAssistantId: string) => void;
  retryAdmission: (message: ChatMessage) => void;
  sendContinue: () => void;
  tryAgain: () => void;
};

/** One transcript row. Memoised so a streaming delta re-renders only the
 *  bubble being written: every other row's props are primitives, the stable
 *  handlers object, and a `message` whose identity only changes when that
 *  message does. Streaming-only inputs (`activeTool`, `stalled`) are passed
 *  as null/false to rows that are not streaming for the same reason. */
const MessageRow = memo(function MessageRow({
  activeTool,
  conversationId,
  handlers,
  hasUnresolvedCommand,
  isLastAssistant,
  isRunning,
  isStreamingThis,
  message,
  stalled,
  progressLabel,
}: {
  activeTool: string | null;
  conversationId: string;
  handlers: MessageRowHandlers;
  hasUnresolvedCommand: boolean;
  isLastAssistant: boolean;
  isRunning: boolean;
  isStreamingThis: boolean;
  message: ChatMessage;
  stalled: boolean;
  progressLabel: string | null;
}) {
      const isAssistant = message.role === "assistant";

      // A finished assistant turn with no text, no tool activity, and no
      // failure has nothing to show. The server drops these from stored
      // transcripts, but in-memory turns can still end empty — without
      // this they render as a bare avatar row with nothing under it.
      if (
        isAssistant
        && !isStreamingThis
        && !message.state
        && message.content.length === 0
        && !(message.toolEvents && message.toolEvents.length > 0)
        && !(message.uiParts && message.uiParts.length > 0)
      ) {
        return null;
      }

      // Surfaces open their conversation with a skill invocation
      // ("/create-agent"). That is an instruction to Hermes, not a
      // sentence the person wrote — a full-width bubble gives it the
      // weight of one. A small chip keeps the transcript honest about
      // how the conversation started without shouting it.
      if (!isAssistant && !message.attachments?.length && /^\/[a-z0-9][\w-]*(\s|$)/i.test(message.content.trim())) {
        return (
          <div className="chat-message chat-message-command" data-role="user" key={message.id}>
            <span className="command-chip">
              <Terminal aria-hidden="true" size={12} />
              <code>{message.content.trim().split("\n")[0]}</code>
            </span>
          </div>
        );
      }

      if (!isAssistant && isApprovalContinuationMessage(message.content)) {
        return <div className="chat-message chat-message-command" data-role="user"><span className="command-chip">Continue approved action</span></div>;
      }

      const isThinking = isAssistant && isStreamingThis && message.content.length === 0;
      const showToolPill = isAssistant && isStreamingThis && Boolean(activeTool);
      // Never on an errored bubble: an infrastructure error must not get
      // a Copy or a Publish-to-Company button. Completed messages stay
      // actionable while an unrelated turn streams — only the bubble
      // currently being written hides its actions.
      const showActions =
        isAssistant
        && message.content.length > 0
        && !isStreamingThis
        && message.state !== "error";
      const showUserActions = !isAssistant && message.content.length > 0;

      return (
        <div className="chat-message" data-role={message.role} key={message.id}>
          {message.attachments && message.attachments.length > 0 ? (
            <div className="message-attachments">
              {message.attachments.map((attachment) => (
                <Image alt={attachment.name} height={210} key={attachment.id} src={attachment.dataUrl} unoptimized width={240} />
              ))}
            </div>
          ) : null}

          {isAssistant ? (
            <div className="message-header">
              <span className="message-avatar">
                <SaadMascot decorative size="mini" state="resting" />
              </span>
              <span className="message-name">Saad</span>
              {showToolPill && activeTool ? (
                <span className="tool-pill">
                  <span aria-hidden="true" className="tool-pill-dot" />
                  {humanizeTool(activeTool)}
                </span>
              ) : null}
            </div>
          ) : null}

          {isAssistant && message.reasoning ? (
            <ReasoningDisclosure text={message.reasoning} />
          ) : null}

          {isAssistant && message.toolEvents && message.toolEvents.length > 0 ? (
            <ToolTimeline endedAt={message.toolsEndedAt} events={message.toolEvents} />
          ) : null}

          {isAssistant && message.uiParts && message.uiParts.length > 0 ? (
            <ChatUiPartList onIntent={handlers.onChatUiIntent} parts={message.uiParts} />
          ) : null}

          {isThinking ? (
            <>
              <div className="thinking-row">
                <SaadMascot decorative size="compact" state="thinking" />
                <span aria-hidden="true" className="thinking-dots"><i /><i /><i /></span>
                <span>{progressLabel ?? "Waiting for the next response"}</span>
              </div>
              {stalled ? (
                <p className="thinking-stalled" role="status">
                  Saad is still busy — it may be working on another
                  conversation, waiting on the model, or inside a long
                  tool call. You can request Stop, but silence alone
                  will never cancel the run automatically.
                </p>
              ) : null}
            </>
          ) : isAssistant ? (
            <div className="message-body">
              <ChatMarkdown content={message.content} />
              {isStreamingThis ? <span aria-hidden="true" className="stream-caret" /> : null}
            </div>
          ) : (
            <>
              {message.retry ? <span className="retry-chip">Retry</span> : null}
              <div className="message-bubble">
                <p>{message.content}</p>
              </div>
            </>
          )}

          {message.state === "error" ? (
            <div className="message-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} />
              <div className="message-error-body">
                <strong>{message.content.length > 0 ? "Reply interrupted" : "Saad couldn't finish this reply"}</strong>
                <span>{message.errorText}</span>
              </div>
              <button
                className="message-error-retry"
                disabled={isRunning || hasUnresolvedCommand}
                onClick={() => handlers.retry(message.id)}
                title="Starts a new command; review partial output and external effects first"
                type="button"
              >
                <RotateCcw aria-hidden="true" size={13} />
                Run again
              </button>
            </div>
          ) : null}

          {message.state === "uncertain" ? (
            <div className="message-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} />
              <div className="message-error-body">
                <strong>{message.executorStopped ? "Execution stopped · effects need review" : "Outcome needs review · stop not confirmed"}</strong>
                <span>{message.errorText}</span>
              </div>
              <button
                className="message-error-retry"
                disabled={isRunning}
                onClick={() => handlers.acknowledgeUncertain(message)}
                type="button"
              >
                <Check aria-hidden="true" size={13} />
                I checked
              </button>
              <button
                className="message-error-retry"
                disabled={isRunning}
                onClick={() => handlers.recheckCommand(message)}
                type="button"
              >
                <RotateCcw aria-hidden="true" size={13} />
                Check again
              </button>
            </div>
          ) : null}

          {message.state === "admission-unknown" ? (
            <div className="message-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} />
              <div className="message-error-body">
                <strong>Admission not yet proven</strong>
                <span>{message.errorText}</span>
              </div>
              <button
                className="message-error-retry"
                disabled={isRunning}
                onClick={() => handlers.recheckCommand(message)}
                type="button"
              >
                <RotateCcw aria-hidden="true" size={13} />
                Check again
              </button>
              <button
                className="message-error-retry"
                disabled={isRunning}
                onClick={() => handlers.retryAdmission(message)}
                title="Reuses the same command id; it cannot create a second execution"
                type="button"
              >
                <Check aria-hidden="true" size={13} />
                Retry safely
              </button>
            </div>
          ) : null}

          {message.state === "result-unavailable" ? (
            <div className="message-error" role="alert">
              <AlertTriangle aria-hidden="true" size={15} />
              <div className="message-error-body">
                <strong>Exact result unavailable</strong>
                <span>{message.errorText}</span>
              </div>
              {message.commandId ? (
                <button
                  className="message-error-retry"
                  disabled={isRunning}
                  onClick={() => handlers.recheckCommand(message)}
                  type="button"
                >
                  <RotateCcw aria-hidden="true" size={13} />
                  Check again
                </button>
              ) : null}
              <button
                className="message-error-retry"
                disabled={isRunning}
                onClick={() => handlers.acknowledgeUnavailable(message)}
                type="button"
              >
                <Check aria-hidden="true" size={13} />
                I checked
              </button>
            </div>
          ) : null}

          {message.state === "resolved" ? (
            <div className="message-stopped" role="status">
              <span>{message.errorText || "Outcome reviewed"}</span>
            </div>
          ) : null}

          {message.state === "blocked" ? (
            <div className="message-error" role="status">
              <AlertTriangle aria-hidden="true" size={15} />
              <div className="message-error-body">
                <strong>Goal blocked</strong>
                <span>{message.errorText}</span>
              </div>
            </div>
          ) : null}

          {message.state === "stopped" ? (
            <div className="message-stopped">
              <span>Stopped</span>
              <button className="message-continue" disabled={isRunning} onClick={handlers.sendContinue} type="button">
                Continue
              </button>
            </div>
          ) : null}

          {showActions ? (
            <div className="message-actions">
              {sourcesConsulted(message.toolEvents).map((label) => (
                <span
                  className="source-chip"
                  key={label}
                  title="Saad consulted this source during the reply. Results stay inside the runtime."
                >
                  Checked {label}
                </span>
              ))}
              <CopyMessageButton content={message.content} />
              {message.content.trim()
                ? <MakeTaskButton content={message.content} conversationId={conversationId} />
                : null}
              {isLastAssistant && !message.state ? (
                <button
                  className="message-action-button"
                  disabled={isRunning || hasUnresolvedCommand}
                  onClick={handlers.tryAgain}
                  title="Re-send your last message for a fresh answer"
                  type="button"
                >
                  <RotateCcw aria-hidden="true" size={13} />
                  Try again
                </button>
              ) : null}
            </div>
          ) : null}

          {showUserActions ? (
            <div className="message-actions">
              <CopyMessageButton content={message.content} />
              <button
                className="message-action-button"
                disabled={isRunning || hasUnresolvedCommand}
                onClick={() => handlers.editMessage(message)}
                title="Load this message into the composer"
                type="button"
              >
                <Pencil aria-hidden="true" size={13} />
                Edit
              </button>
            </div>
          ) : null}
        </div>
      );
});

export function HermesComposer({
  autoFocusInput = false,
  composerApiRef,
  conversationId,
  conversationTitle,
  emptyTitle,
  firstName,
  initialPrompt,
  initialMessages = [],
  onAssistantTurnEnd,
  onActiveToolChange,
  onReplyPreview,
  onDraftChange,
  onConversationActivity,
  onRunningChange,
  onMessagesChange,
  onRuntimeStateChange,
  placeholder = "Message Saad",
  recoveryPrincipal,
  resumeIncompleteTurn = false,
  selectedModel = null,
  suggestions = SUGGESTIONS,
  workspaceMode,
  agentId,
  browserAgentId,
}: HermesComposerProps) {
  const reviewApprovals = useSearchParams().get("review") === "approvals" && workspaceMode === "personal";
  const [runObserverId] = useState(() => crypto.randomUUID());
  const [input, setInput] = useState("");
  // A restored transcript that ends on the person's own message is an answer in
  // flight, not an ignored question: the runtime kept working after the page
  // navigated away. The surface opens in the state that turn left it in, and
  // waits for it below.
  const [resumeAssistantId] = useState(() =>
    resumeIncompleteTurn && initialMessages.at(-1)?.role === "user" ? crypto.randomUUID() : null,
  );
  const [messages, setMessages] = useState<ChatMessage[]>(
    resumeAssistantId
      ? [...initialMessages, { content: "", id: resumeAssistantId, role: "assistant" }]
      : initialMessages,
  );
  // Computed once per render, shared by tryAgain() (needs the index, to find
  // the user message right before it) and the render below (needs just the
  // id, to gate the "Try again" affordance to the LAST assistant reply only —
  // re-rolling an answer from the middle of the transcript would fork it).
  const lastAssistantIndex = useMemo(
    () => messages.findLastIndex((message) => message.role === "assistant"),
    [messages],
  );
  const [runtimeState, setRuntimeState] = useState<RuntimeState>("checking");
  const [runLabel, setRunLabel] = useState(
    resumeAssistantId ? "Saad is still working on this…" : "Checking cloud runtime…",
  );
  const [isRunning, setIsRunning] = useState(Boolean(resumeAssistantId));
  // A plain seconds counter, not a Date.now() delta: the render stays pure and
  // second-granularity drift is invisible. For a resumed run the true start is
  // unknown; counting from page load still shows the run is alive and moving.
  const [runSeconds, setRunSeconds] = useState<number | null>(resumeAssistantId ? 0 : null);
  const [streamingId, setStreamingId] = useState<string | null>(resumeAssistantId);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [progress, setProgress] = useState(() => initialRuntimeProgress(0));
  const progressRef = useRef(progress);
  const [progressNow, setProgressNow] = useState(0);
  const [showProgress, setShowProgress] = useState(false);
  useEffect(() => {
    onActiveToolChange?.(activeTool);
  }, [activeTool, onActiveToolChange]);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [goalMode, setGoalMode] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [stopPending, setStopPending] = useState(false);
  const [steerPending, setSteerPending] = useState(false);
  // A turn that has been running without any SSE frame for a while is
  // probably waiting on a slow or stalled model — say so instead of leaving
  // the thinking dots to spin forever with no information.
  const [stalled, setStalled] = useState(false);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [showJumpButton, setShowJumpButton] = useState(false);
  // True only when content actually arrived while scrolled away — the pill's
  // "New messages" label must not lie just because the view is unpinned.
  const [freshBelow, setFreshBelow] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  // A message loaded back into the composer via Edit. Runtime sessions are
  // append-only, so editing sends a new message — the chip says so.
  const [editingNote, setEditingNote] = useState<null | { hadAttachments: boolean }>(null);
  // Screen-reader turn lifecycle: the transcript itself is not a live region
  // (a streaming reply would be announced word by word); this one line is.
  const [turnAnnouncement, setTurnAnnouncement] = useState("");
  const [commandRecoveryReady, setCommandRecoveryReady] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const [isDictating, setIsDictating] = useState(false);
  const dragDepthRef = useRef(0);
  const recognitionRef = useRef<MinimalSpeechRecognition | null>(null);
  const dictationBaseRef = useRef("");
  const dictationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The completed reply text for this run — read after the stream ends to
  // optionally speak it aloud without reaching into React state mid-async.
  const finalReplyRef = useRef("");
  const replyTerminalRef = useRef(false);
  // runTurn() is a long-lived async closure created at send time; reading
  // `speakReplies` (the state variable) inside it would freeze whatever the
  // mute toggle was AT THAT MOMENT for the whole turn — muting mid-run would
  // still speak the finished reply, and unmuting mid-run would stay silent.
  // Read this ref at speak time instead so a toggle during the run takes
  // effect immediately.
  const speakRepliesRef = useRef(speakReplies);
  const channelRef = useRef<ChatChannel | null>(null);
  const resumePendingRef = useRef(Boolean(resumeAssistantId));
  const openedRef = useRef(false);
  const turnOwnerRef = useRef(new ChatTurnOwner());
  // Holds the in-flight browser reader. A browser disconnect now only detaches
  // from the server-side run; explicit Stop also calls the command DELETE route,
  // which owns the runtime AbortController and performs the real cancellation.
  const abortRef = useRef<AbortController | null>(null);
  const activeCommandIdRef = useRef<string | null>(null);
  const stopPendingRef = useRef(false);
  const stopPendingCommandIdRef = useRef<string | null>(null);
  const stopOutcomeRef = useRef<{
    commandId: string;
    outcome: "confirmed" | "reconcile" | "uncertain";
  } | null>(null);
  const stopTurnRef = useRef<() => boolean>(() => false);
  const lastFrameRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const draftKey = draftKeyFor(recoveryPrincipal, workspaceMode, conversationId);
  const [draftSave] = useState(() => new ChatDraftSave((value) => {
    persistDraft(recoveryPrincipal, draftKey, value);
    onDraftChange?.(conversationId, value.trim().length > 0);
  }));
  const commandStorageKey = activeCommandStorageKey(
    recoveryPrincipal,
    workspaceMode,
    conversationId,
    agentId,
  );
  const goalModeStorageKey = `hermes-goal-mode:${recoveryPrincipal}:${workspaceMode}`;
  // Per-conversation "read replies aloud" preference; muted by default.
  const speakKey = `hermes-speak:${recoveryPrincipal}:${workspaceMode}:${conversationId}`;
  const lastMessageContent = messages.at(-1)?.content;
  const hasTranscript = messages.length > 0;
  const hasUnresolvedCommand = messages.some((message) =>
    message.state === "admission-unknown" ||
    message.state === "uncertain" ||
    message.state === "result-unavailable"
  );
  // Keep navigation's cache current without lifting per-token renders into the
  // entire sidebar. The identity travels with every asynchronous update.
  useEffect(() => {
    onMessagesChange?.(conversationId, messages);
  }, [conversationId, messages, onMessagesChange]);

  // A warmed transcript can be refreshed after mount. Only adopt that refresh
  // while idle; a local send or recovery remains authoritative.
  const previousInitialMessagesRef = useRef(initialMessages);
  useEffect(() => {
    if (previousInitialMessagesRef.current === initialMessages) return;
    previousInitialMessagesRef.current = initialMessages;
    if (isRunning || hasUnresolvedCommand || activeCommandIdRef.current) return;
    setMessages(initialMessages);
  }, [initialMessages, isRunning, hasUnresolvedCommand]);

  // Detected after mount (not at render) so SSR and the first client paint
  // agree — the mic and speaker buttons appear once the capability is known.
  const [voiceSupport, setVoiceSupport] = useState({ dictate: false, speak: false });

  // Transcript rows get one stable handlers object; each member forwards to
  // the closure from the latest render, so memoised rows never call a stale
  // `send`/`retry` while their own props are unchanged.
  const latestRowHandlersRef = useRef<MessageRowHandlers | null>(null);
  const queuedApprovalRef = useRef<{ conversationId: string; commandId: string; value: unknown }[]>([]);
  useEffect(() => {
    latestRowHandlersRef.current = {
      acknowledgeUnavailable: (message) => { void acknowledgeUnavailable(message); },
      acknowledgeUncertain: (message) => { void acknowledgeUncertain(message); },
      editMessage,
      onChatUiIntent: handleChatUiIntent,
      recheckCommand: (message) => { void recheckCommand(message); },
      retry,
      retryAdmission,
      sendContinue: () => { void send("Continue.", []); },
      tryAgain,
    };
  });
  const [rowHandlers] = useState<MessageRowHandlers>(() => ({
    acknowledgeUnavailable: (message) => latestRowHandlersRef.current?.acknowledgeUnavailable(message),
    acknowledgeUncertain: (message) => latestRowHandlersRef.current?.acknowledgeUncertain(message),
    editMessage: (message) => latestRowHandlersRef.current?.editMessage(message),
    onChatUiIntent: (value) => latestRowHandlersRef.current?.onChatUiIntent(value),
    recheckCommand: (message) => latestRowHandlersRef.current?.recheckCommand(message),
    retry: (id) => latestRowHandlersRef.current?.retry(id),
    retryAdmission: (message) => latestRowHandlersRef.current?.retryAdmission(message),
    sendContinue: () => latestRowHandlersRef.current?.sendContinue(),
    tryAgain: () => latestRowHandlersRef.current?.tryAgain(),
  }));

  useEffect(() => {
    if (isRunning || hasUnresolvedCommand) return;
    queuedApprovalRef.current = queuedApprovalRef.current.filter((item) => item.conversationId === conversationId);
    const queued = queuedApprovalRef.current.shift();
    if (queued) latestRowHandlersRef.current?.onChatUiIntent(queued.value);
  }, [conversationId, isRunning, hasUnresolvedCommand]);

  // UI payloads are intentionally browser-local. Runtime transcript ids let a
  // refreshed conversation reattach them without putting tool data in Supabase.
  // Arrays that came from storage, or were already written, are remembered so
  // the persist effect below never re-serialises them on every render.
  const persistedUiPartsRef = useRef(new WeakSet<ChatUiPart[]>());
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const storage = chatUiBrowserStorage();
      if (!storage) return;
      const stored = readChatUiConversation(storage, { agentId, conversationId, recoveryPrincipal, workspaceMode });
      if (Object.keys(stored).length === 0) return;
      setMessages((current) => {
        let changed = false;
        const hydrated = current.map((message) => {
          if (message.role !== "assistant" || message.uiParts?.length) return message;
          const uiParts = stored[message.runtimeMessageId ?? message.id];
          if (!uiParts?.length) return message;
          changed = true;
          persistedUiPartsRef.current.add(uiParts);
          return { ...message, runtimeMessageId: message.runtimeMessageId ?? message.id, uiParts };
        });
        return changed ? hydrated : current;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [agentId, conversationId, recoveryPrincipal, workspaceMode]);

  useEffect(() => {
    let storage: Storage | null | undefined;
    for (const message of messages) {
      if (message.role !== "assistant" || !message.runtimeMessageId || !message.uiParts?.length) continue;
      if (persistedUiPartsRef.current.has(message.uiParts)) continue;
      if (message.uiParts.some((part) => part.phase === "streaming")) continue;
      storage ??= chatUiBrowserStorage();
      if (!storage) return;
      const written = writeChatUiParts(storage, {
        agentId,
        conversationId,
        recoveryPrincipal,
        workspaceMode,
      }, message.runtimeMessageId, message.uiParts);
      if (written) persistedUiPartsRef.current.add(message.uiParts);
    }
  }, [agentId, conversationId, messages, recoveryPrincipal, workspaceMode]);

  // Tick once a second while a run is live so the clock in the status row
  // advances; the interval dies with the run.
  const hasRunClock = runSeconds !== null;
  useEffect(() => {
    if (!isRunning || !hasRunClock) return;
    const interval = window.setInterval(
      () => {
        setRunSeconds((seconds) => (seconds === null ? seconds : seconds + 1));
        setProgressNow(Date.now());
      },
      1000,
    );
    return () => window.clearInterval(interval);
  }, [isRunning, hasRunClock]);
  const runClock = isRunning && runSeconds !== null ? formatRunClock(runSeconds) : null;

  useEffect(() => {
    stopTurnRef.current = () => {
      const controller = abortRef.current;
      const commandId = activeCommandIdRef.current;
      if (!controller || !commandId) return false;
      if (stopPendingRef.current) return true;
      stopSpeaking();
      stopPendingRef.current = true;
      stopPendingCommandIdRef.current = commandId;
      setStopPending(true);
      setRunLabel("Confirming Stop…");
      setTurnAnnouncement("Confirming stop with the runtime");
      void (async () => {
        const stopRequestController = new AbortController();
        // Server Stop first waits for the runtime executor's terminal ACK, then
        // for the ledger finalizer. Leave room for both bounded phases.
        const stopRequestTimeout = window.setTimeout(() => stopRequestController.abort(), 25_000);
        try {
          const response = await stopCommandRequest(
            { agentId, commandId, conversationId, recoveryPrincipal, workspaceMode },
            stopRequestController.signal,
          );
          const body = await response.json().catch(() => ({})) as { error?: string; state?: string; executorStopped?: boolean };
          const stopDisposition = classifyStopResponse({
            ok: response.ok,
            state: body.state,
            status: response.status,
          });
          const sameRun = activeCommandIdRef.current === commandId && abortRef.current === controller;
          if (!sameRun) return;
          if (body.executorStopped === true) {
            setMessages((current) => current.map((message) => message.commandId === commandId ? { ...message, executorStopped: true } : message));
          }
          if (stopDisposition === "confirmed") {
            stopOutcomeRef.current = { commandId, outcome: "confirmed" };
            removeDurableCommand(commandStorageKey, commandId);
            activeCommandIdRef.current = null;
            controller.abort();
          } else if (stopDisposition === "uncertain") {
            stopOutcomeRef.current = { commandId, outcome: "uncertain" };
            controller.abort();
          } else if (stopDisposition === "reconcile") {
            // The terminal transition won the race with Stop. Detach this
            // browser reader and ask the command-specific status route for the
            // authoritative outcome instead of claiming that Stop succeeded.
            stopOutcomeRef.current = { commandId, outcome: "reconcile" };
            controller.abort();
          } else {
            if (body.executorStopped === true) {
              setRunLabel("Execution stopped · confirming outcome");
              setTurnAnnouncement("Execution stopped; the final outcome is still being confirmed");
            } else {
              toast.error(body.error || "Stop was not confirmed. Saad may still be running.");
              setRunLabel("Stop not confirmed · still monitoring");
              setTurnAnnouncement("Stop was not confirmed; the run is still being monitored");
            }
          }
        } catch {
          if (activeCommandIdRef.current !== commandId || abortRef.current !== controller) return;
          toast.error("Stop was not confirmed. Saad may still be running.");
          setRunLabel("Stop not confirmed · still monitoring");
          setTurnAnnouncement("Stop was not confirmed; the run is still being monitored");
        } finally {
          window.clearTimeout(stopRequestTimeout);
          if (stopPendingCommandIdRef.current === commandId) {
            stopPendingCommandIdRef.current = null;
            stopPendingRef.current = false;
            setStopPending(false);
          }
        }
      })();
      return true;
    };
    return () => { stopTurnRef.current = () => false; };
  }, [agentId, commandStorageKey, conversationId, recoveryPrincipal, workspaceMode]);

  useEffect(() => {
    if (!isRunning) return;
    lastFrameRef.current = nowMillis();
    const timer = setInterval(() => {
      if (stallState(nowMillis() - lastFrameRef.current) === "stalled") setStalled(true);
    }, 5_000);
    return () => clearInterval(timer);
  }, [isRunning]);

  // Hydrate any saved draft once, after the SSR-safe first paint — the composer
  // remounts (key={conversationId}) per conversation, so this runs per switch.
  useEffect(() => {
    clearLegacyUnscopedChatStorage(window.localStorage);
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(draftKey);
    } catch {
      stored = null;
    }
    if (stored) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setInput(stored);
      onDraftChange?.(conversationId, true);
    }
    return () => draftSave.flush();
    // Mount-only: keyed remount gives us a fresh draftKey per conversation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    speakRepliesRef.current = speakReplies;
  }, [speakReplies]);

  // Mount-only per conversation (keyed remount): spoken-replies preference,
  // cross-tab channel, focus, and the imperative handle for shortcuts.
  useEffect(() => {
    let storedSpeak = false;
    let storedGoalMode = false;
    try {
      storedSpeak = window.localStorage.getItem(speakKey) === "true";
      storedGoalMode = window.localStorage.getItem(goalModeStorageKey) === "true";
    } catch {
      // Browser storage is optional; both preferences default to off.
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSpeakReplies(storedSpeak);
    setGoalMode(storedGoalMode);
    setVoiceSupport({ dictate: getSpeechRecognition() !== null, speak: canSpeakReplies() });
    channelRef.current = openChatChannel();
    const unsubscribe = channelRef.current?.subscribe((event) => {
      // Another tab is about to stream into this conversation — object only
      // while this tab actually holds a live stream for it.
      if (event.type === "claim" && event.conversationId === conversationId && abortRef.current !== null) {
        channelRef.current?.post({ claimId: event.claimId, conversationId, type: "busy" });
      }
    });
    if (autoFocusInput) textareaRef.current?.focus();
    return () => {
      unsubscribe?.();
      channelRef.current?.close();
      channelRef.current = null;
    };
    // Mount-only: keyed remount gives a fresh conversation scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!composerApiRef) return;
    composerApiRef.current = {
      focusInput: () => textareaRef.current?.focus(),
      stop: () => {
        return stopTurnRef.current();
      },
    };
    return () => {
      composerApiRef.current = null;
    };
  }, [composerApiRef]);

  // Dictation and speech synthesis must not outlive the surface.
  useEffect(() => () => {
    recognitionRef.current?.abort();
    clearTimeout(dictationTimerRef.current);
    stopSpeaking();
  }, []);

  // Persist the composer text 400ms after the last keystroke. Driven from the
  // change/apply handlers rather than an effect on `input` so hydrating a draft
  // never schedules a write that could clobber it.
  function scheduleDraftSave(value: string) {
    draftSave.schedule(value);
  }

  function clearDraft() {
    draftSave.clear();
  }

  useEffect(() => {
    if (!pinnedToBottom) return;
    if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
    scrollFrameRef.current = requestAnimationFrame(() => {
      transcriptEndRef.current?.scrollIntoView({ block: "end" });
      scrollFrameRef.current = null;
    });
    return () => {
      if (scrollFrameRef.current !== null) cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    };
  }, [lastMessageContent, messages.length, pinnedToBottom]);

  // Honest jump pill: "New messages" only when content really arrived while
  // the view was scrolled away. Deliberately keyed to content changes alone —
  // merely scrolling up must not light it up.
  useEffect(() => {
    if (pinnedToBottom) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFreshBelow(true);
    // pinnedToBottom is read, not watched — see comment above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastMessageContent, messages.length]);

  useEffect(() => {
    const container = transcriptRef.current;
    if (!container) return;
    function evaluatePinned() {
      if (!container) return;
      const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
      const pinned = distanceFromBottom < 120;
      setPinnedToBottom(pinned);
      setShowJumpButton(!pinned);
      if (pinned) setFreshBelow(false);
    }
    evaluatePinned();
    container.addEventListener("scroll", evaluatePinned, { passive: true });
    return () => container.removeEventListener("scroll", evaluatePinned);
  }, [hasTranscript]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
  }, [input]);

  // The browser Supabase client is only needed to notice an identity change
  // (a different account signing in on this tab), so it loads after
  // hydration instead of sitting in the chat route's critical bundle.
  useEffect(() => {
    let originalUserId: string | null | undefined;
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    void import("@/lib/supabase/client").then(({ createClient }) => {
      if (disposed) return;
      // The preview shell intentionally runs without a configured account.
      // Auth is still checked by the command API when an account is available.
      if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY && !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) return;
      const supabase = createClient();
      void supabase.auth.getUser().then(({ data }) => {
        if (!disposed) originalUserId = data.user?.id ?? null;
      }).catch(() => {});
      const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
        const nextUserId = session?.user.id ?? null;
        if (originalUserId === undefined) {
          originalUserId = nextUserId;
          return;
        }
        if (nextUserId !== originalUserId) window.location.reload();
      });
      unsubscribe = () => subscription.unsubscribe();
      if (disposed) unsubscribe();
    }).catch(() => {});
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ principal: recoveryPrincipal, workspace: workspaceMode });
    async function checkIdentityAndRuntime() {
      try {
        const response = await fetch(`/api/hermes/status?${query}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 409) {
          const body = await response.json().catch(() => ({})) as { state?: unknown };
          if (body.state === "identity_changed") {
            window.location.reload();
            return;
          }
        }
        const state: RuntimeState = response.ok ? "connected" : "disconnected";
        setRuntimeState(state);
        onRuntimeStateChange?.(state);
        // "Saad is still working on this" outranks a health check that happens
        // to land while the answer is still being waited for.
        if (resumePendingRef.current) return;
        setRunLabel(response.ok ? connectedLabel(workspaceMode) : "Runtime bridge not connected");
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setRuntimeState("disconnected");
        onRuntimeStateChange?.("disconnected");
        setRunLabel("Runtime bridge not connected");
      }
    }
    void checkIdentityAndRuntime();
    function revalidateWhenVisible() {
      if (document.visibilityState === "visible") void checkIdentityAndRuntime();
    }
    document.addEventListener("visibilitychange", revalidateWhenVisible);
    return () => {
      document.removeEventListener("visibilitychange", revalidateWhenVisible);
      controller.abort();
    };
  }, [onRuntimeStateChange, recoveryPrincipal, workspaceMode]);

  function updateAssistant(messageId: string, updater: (content: string) => string) {
    setMessages((current) =>
      current.map((message) =>
        message.id === messageId ? { ...message, content: updater(message.content) } : message,
      ),
    );
  }

  function updateToolUiParts(
    messageId: string,
    eventName: string,
    payload: RuntimeEventPayload,
    query: string,
  ) {
    setMessages((current) =>
      current.map((message) => {
        if (message.id !== messageId) return message;
        const uiParts = reduceChatUiRuntimeEvent(message.uiParts, {
          assistantMessageId: messageId,
          eventName,
          payload,
          query,
        });
        if ((!message.uiParts && uiParts.length === 0) || uiParts === message.uiParts) return message;
        return { ...message, uiParts };
      }),
    );
  }

  // A turn that ends without `tool.completed`/`tool.failed` (Stop, dropped
  // stream, run failure) must not leave a surface spinning forever.
  function finalizeChatUiParts(messageId: string) {
    setMessages((current) =>
      current.map((message) => {
        if (message.id !== messageId || !message.uiParts) return message;
        const uiParts = failStreamingChatUiParts(message.uiParts);
        return uiParts === message.uiParts ? message : { ...message, uiParts };
      }),
    );
  }

  function appendReasoning(messageId: string, delta: string) {
    setMessages((current) =>
      current.map((message) =>
        message.id === messageId
          ? { ...message, reasoning: (message.reasoning ?? "") + delta }
          : message,
      ),
    );
  }

  // Stamp the turn's end so the last tool in the timeline can show its elapsed
  // time; only touches messages that actually recorded tool activity.
  function finalizeToolTimeline(messageId: string) {
    setMessages((current) =>
      current.map((message) =>
        message.id === messageId && message.toolEvents && message.toolEvents.length > 0
          ? { ...message, toolsEndedAt: Date.now() }
          : message,
      ),
    );
  }

  function handleRuntimeEvent(assistantId: string, event: RuntimeEvent, query: string) {
    const { eventName, payload } = event;
    lastFrameRef.current = nowMillis();
    setStalled(false);
    updateToolUiParts(assistantId, eventName, payload, query);
    const now = Date.now();
    const previous = progressRef.current;
    const next = reduceRuntimeProgress(previous, eventName, payload, now);
    if (next !== previous) {
      progressRef.current = next;
      setProgress(next);
      setProgressNow(now);
      setActiveTool(next.calls.filter((call) => call.durationMs === undefined).at(-1)?.name ?? null);
      if (next.calls !== previous.calls) markMessage(assistantId, { toolEvents: next.calls });
    }
    if (eventName === "assistant.delta" && payload.delta) {
      finalReplyRef.current += payload.delta;
      updateAssistant(assistantId, (content) => content + payload.delta);
    } else if (eventName === "assistant.completed" && typeof payload.content === "string") {
      replyTerminalRef.current = isRuntimeReplyTerminal(eventName);
      setActiveTool(null);
      finalReplyRef.current = payload.content || "";
      updateAssistant(assistantId, () => payload.content || "");
      const persistedId = typeof payload.persisted_message_id === "string"
        ? payload.persisted_message_id
        : typeof payload.persisted_message_id === "number" && Number.isSafeInteger(payload.persisted_message_id)
          ? String(payload.persisted_message_id)
          : undefined;
      if (persistedId) markMessage(assistantId, { runtimeMessageId: persistedId });
    } else if (eventName === "tool.progress") {
      // The runtime maps its reasoning stream onto tool.progress with the
      // reserved "_thinking" tool name; structured browser progress is reduced above.
      const toolName = payload.tool_name || payload.tool;
      if (toolName === "_thinking" && payload.delta) {
        appendReasoning(assistantId, payload.delta);
      }
    } else if (eventName === "run.cancelled") {
      markMessage(assistantId, { executorStopped: true });
      throw new Error("The runtime cancelled this run.");
    } else {
      const failure = runtimeFailureMessage(eventName, payload, "Saad stopped unexpectedly.");
      if (failure) throw new Error(failure);
    }
    // Unknown event names fall through silently — forward compatibility with
    // richer runtime streams (run.started, message.started, run.completed…).
  }

  function jumpToLatest() {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    setPinnedToBottom(true);
    setShowJumpButton(false);
    setFreshBelow(false);
  }

  function applySuggestion(suggestion: string) {
    setInput(suggestion);
    scheduleDraftSave(suggestion);
    textareaRef.current?.focus();
  }

  function markMessage(messageId: string, patch: Partial<ChatMessage>) {
    setMessages((current) =>
      current.map((message) => (message.id === messageId ? { ...message, ...patch } : message)),
    );
  }

  async function waitForCommandResolution(
    commandId: string,
    signal: AbortSignal,
  ): Promise<ReconciledCommand> {
    let pollDelayMs = 500;
    let firstMissingAt: number | null = null;
    while (!signal.aborted) {
      try {
        const response = await fetch(chatCommandUrl({
          agentId,
          commandId,
          conversationId,
          recoveryPrincipal,
          workspaceMode,
        }), {
          cache: "no-store",
          signal,
        });
        if (response.status === 404) {
          firstMissingAt ??= nowMillis();
          // Elapsed time can never prove that a disconnected POST will not
          // arrive later. Surface a recoverable, SAME-ID admission state; a
          // fresh UUID here could execute both the late request and its retry.
          if (nowMillis() - firstMissingAt >= 10_000) return { kind: "admission_unknown" };
        } else if (response.ok) {
          firstMissingAt = null;
          const resolution = classifyChatCommandStatus(
            parseChatCommandStatus(await response.json()),
          );
          if (resolution.kind !== "pending") return resolution;
          setRuntimeState("connected");
          onRuntimeStateChange?.("connected");
          setRunLabel("Reconnecting to this run…");
        } else if (response.status >= 400 && response.status < 500) {
          const body = await response.json().catch(() => undefined);
          throw new ChatPostError(errorMessage(body), response.status);
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        if (error instanceof ChatPostError) throw error;
        setRuntimeState("disconnected");
        onRuntimeStateChange?.("disconnected");
        setRunLabel("Connection lost · safely reconciling this run…");
      }
      await abortableDelay(pollDelayMs, signal);
      pollDelayMs = Math.min(pollDelayMs * 2, RESUME_POLL_MAX_INTERVAL_MS);
    }
    throw new DOMException("Aborted", "AbortError");
  }

  async function reconcileAfterInterruption(
    commandId: string,
    signal: AbortSignal,
  ): Promise<ReconciledCommand> {
    try {
      return await waitForCommandResolution(commandId, signal);
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
      const recordedStop = stopOutcomeRef.current?.commandId === commandId
        ? stopOutcomeRef.current
        : null;
      if (recordedStop) stopOutcomeRef.current = null;
      const stopOutcome = recordedStop?.outcome;
      if (stopOutcome === "confirmed") return { kind: "cancelled" };
      if (stopOutcome === "uncertain") return { kind: "uncertain" };
      if (stopOutcome === "reconcile") {
        return waitForCommandResolution(commandId, new AbortController().signal);
      }
      // An unexplained browser abort is not proof of cancellation.
      return { kind: "uncertain" };
    }
  }

  function renderCommandResolution(
    assistantId: string,
    resolution: ReconciledCommand,
  ): { preserveCommand: boolean; turnSucceeded: boolean } {
    setRuntimeState("connected");
    onRuntimeStateChange?.("connected");
    if (resolution.assistantMessageId) {
      markMessage(assistantId, { runtimeMessageId: resolution.assistantMessageId });
    }
    switch (resolution.kind) {
      case "admission_unknown":
        markMessage(assistantId, {
          errorText: "The Hub cannot yet prove whether this exact command was admitted. Check again or retry admission with the same command id; do not create a new run.",
          state: "admission-unknown",
        });
        setRunLabel(`${connectedLabel(workspaceMode)} · Admission needs confirmation`);
        return { preserveCommand: true, turnSucceeded: false };
      case "succeeded": {
        const answer = withoutGoalStatus(resolution.answer);
        finalReplyRef.current = answer;
        markMessage(assistantId, { content: answer, errorText: undefined, state: undefined });
        setRunLabel(connectedLabel(workspaceMode));
        setTurnAnnouncement("Saad replied");
        if (speakRepliesRef.current && answer) speakMarkdown(answer);
        return { preserveCommand: false, turnSucceeded: true };
      }
      case "blocked":
        if (resolution.answer) {
          const answer = withoutGoalStatus(resolution.answer);
          finalReplyRef.current = answer;
          markMessage(assistantId, { content: answer });
        }
        markMessage(assistantId, {
          errorText: "This goal needs additional input or authority before Saad can continue.",
          state: "blocked",
        });
        setRunLabel(`${connectedLabel(workspaceMode)} · Goal blocked`);
        return { preserveCommand: false, turnSucceeded: false };
      case "failed":
        markMessage(assistantId, {
          errorText: "The runtime reported that this run failed. Review any partial output before running it again.",
          state: "error",
        });
        setRunLabel(`${connectedLabel(workspaceMode)} · Request failed`);
        return { preserveCommand: false, turnSucceeded: false };
      case "cancelled":
        markMessage(assistantId, { state: "stopped" });
        setRunLabel(connectedLabel(workspaceMode));
        return { preserveCommand: false, turnSucceeded: false };
      case "uncertain":
        markMessage(assistantId, {
          errorText: "The connection ended after Saad may have changed something. Check the conversation and connected service, then acknowledge the result before sending another command.",
          state: "uncertain",
        });
        setRunLabel(`${connectedLabel(workspaceMode)} · Outcome needs review`);
        return { preserveCommand: true, turnSucceeded: false };
      case "resolved":
        markMessage(assistantId, {
          errorText: "This uncertain outcome was acknowledged in another tab. No exact reply is available here.",
          state: "resolved",
        });
        setRunLabel(connectedLabel(workspaceMode));
        return { preserveCommand: false, turnSucceeded: false };
      case "result_unavailable":
        markMessage(assistantId, {
          errorText: "The command finished, but its exact reply could not be recovered. Do not run it again until you have checked its external effects.",
          state: "result-unavailable",
        });
        setRunLabel(`${connectedLabel(workspaceMode)} · Exact result unavailable`);
        return { preserveCommand: true, turnSucceeded: false };
      case "pending":
        return { preserveCommand: true, turnSucceeded: false };
    }
  }

  async function acknowledgeUncertain(message: ChatMessage) {
    if (!message.commandId || isRunning) return;
    try {
      const response = await acknowledgeCommandRequest({
        agentId,
        commandId: message.commandId,
        conversationId,
        recoveryPrincipal,
        workspaceMode,
      });
      const body = await response.json().catch(() => ({})) as { error?: string; state?: string };
      if (!acknowledgementSucceeded({ ok: response.ok, state: body.state, status: response.status })) {
        throw new Error(body.error || "This outcome could not be acknowledged.");
      }
      markMessage(message.id, {
        errorText: "You confirmed that you checked the conversation and connected service.",
        state: "resolved",
      });
      removeDurableCommand(commandStorageKey, message.commandId);
      if (activeCommandIdRef.current === message.commandId) activeCommandIdRef.current = null;
      setTurnAnnouncement("Uncertain command acknowledged");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "This outcome could not be acknowledged.");
    }
  }

  async function recheckCommand(message: ChatMessage) {
    if (!message.commandId || isRunning) return;
    const turnOwner = turnOwnerRef.current;
    const ownerToken = turnOwner.acquire();
    if (ownerToken === null) return;
    const controller = new AbortController();
    abortRef.current = controller;
    activeCommandIdRef.current = message.commandId;
    safeStorageSet(commandStorageKey, message.commandId);
    setIsRunning(true);
    setRunSeconds(0);
    setStreamingId(message.id);
    setRunLabel("Checking the exact command state…");
    onRunningChange?.(true, conversationId, runObserverId);
    try {
      const resolution = await waitForCommandResolution(message.commandId, controller.signal);
      const rendered = renderCommandResolution(message.id, resolution);
      if (!rendered.preserveCommand) {
        removeDurableCommand(commandStorageKey, message.commandId);
        if (activeCommandIdRef.current === message.commandId) activeCommandIdRef.current = null;
      }
      if (rendered.turnSucceeded) {
        onAssistantTurnEnd?.(conversationId);
        if (finalReplyRef.current) onReplyPreview?.(finalReplyRef.current, conversationId);
      }
    } catch (error) {
      markMessage(message.id, {
        errorText: `${error instanceof Error ? error.message : "Status unavailable."} The command was not retried.`,
        state: "result-unavailable",
      });
      setRuntimeState("disconnected");
      onRuntimeStateChange?.("disconnected");
    } finally {
      if (turnOwner.owns(ownerToken)) {
        abortRef.current = null;
        setShowProgress(false);
        setIsRunning(false);
        setStreamingId(null);
        setActiveTool(null);
        onRunningChange?.(false, conversationId, runObserverId);
      }
      turnOwner.release(ownerToken);
    }
  }

  async function retryAdmission(message: ChatMessage) {
    if (!message.commandId || isRunning) return;
    const ownerToken = turnOwnerRef.current.acquire();
    if (ownerToken === null) return;
    const pendingCommand = await readPendingChatCommand(message.commandId, recoveryPrincipal);
    const expectedScope = pendingChatCommandScopeKey({
      agentId,
      conversationId,
      recoveryPrincipal,
      workspaceMode,
    });
    if (!pendingCommand || pendingCommand.scopeKey !== expectedScope) {
      toast.error("The exact saved request is unavailable, so it was not retried.");
      markMessage(message.id, {
        errorText: "The exact saved request is unavailable. Check the conversation and connected services before acknowledging this result.",
        state: "result-unavailable",
      });
      turnOwnerRef.current.release(ownerToken);
      return;
    }
    markMessage(message.id, { errorText: undefined, state: undefined });
    void runTurn({ ...pendingCommand, assistantMessageId: message.id }, ownerToken)
      .finally(() => turnOwnerRef.current.release(ownerToken));
  }

  async function acknowledgeUnavailable(message: ChatMessage) {
    if (isRunning) return;
    try {
      if (message.commandId) {
        const response = await acknowledgeCommandRequest({
          action: "acknowledge_result_unavailable",
          agentId,
          commandId: message.commandId,
          conversationId,
          recoveryPrincipal,
          workspaceMode,
        });
        const body = await response.json().catch(() => ({})) as { error?: string };
        // A 404 is the escape hatch for a command the ledger has no record of —
        // a POST that died before admission, whose envelope has since been
        // evicted. Every recovery action then fails forever (retry has no
        // envelope, re-check 404s, acknowledge 404s) while `hasUnresolvedCommand`
        // keeps the textarea disabled, so the conversation is bricked in this
        // browser and a reload re-reads the stale id and re-bricks it. There is
        // no server-side state left to review and the person has just asserted
        // they checked, so release locally instead of trapping them.
        if (!response.ok && response.status !== 404) {
          throw new Error(body.error || "This result could not be reviewed.");
        }
        // Keep only the opaque command-id hint until the next authoritative
        // GET observes reviewed_at. The full prompt/image envelope is no longer
        // needed and is deleted immediately; on reload the reviewed ledger row
        // resolves the hint instead of trapping the textarea again.
        void deletePendingChatCommand(message.commandId);
        removeDurableCommand(commandStorageKey, message.commandId);
        if (activeCommandIdRef.current === message.commandId) activeCommandIdRef.current = null;
      }
      markMessage(message.id, {
        errorText: "You confirmed that you checked the conversation and any connected service.",
        state: "resolved",
      });
      setTurnAnnouncement("Unavailable result reviewed");
      // The textarea is gated on message state, so a stale in-memory id would
      // keep it disabled even after the ledger agrees the turn is closed.
      if (activeCommandIdRef.current === message.commandId) activeCommandIdRef.current = null;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "This result could not be reviewed.");
    }
  }

  // Ends a dictation session and detaches its handlers. Lives up here because
  // send() (below) stops any live dictation before a message goes out.
  function stopDictation() {
    clearTimeout(dictationTimerRef.current);
    if (recognitionRef.current) {
      recognitionRef.current.onresult = null;
      recognitionRef.current.onend = null;
      recognitionRef.current.onerror = null;
      recognitionRef.current.stop();
      recognitionRef.current = null;
    }
    setIsDictating(false);
  }

  // Streams one turn into an assistant bubble that already exists. Both a fresh
  // send and a retry share this — they differ only in how the bubble got there.
  async function runTurn(
    command: PendingChatCommand,
    ownerToken: number,
  ) {
    if (!turnOwnerRef.current.owns(ownerToken)) return;
    const { assistantMessageId: assistantId, commandId, payload } = command;
    // Persist the exact POST body before initiating any network activity. If
    // IndexedDB is unavailable/full, fail closed: without this envelope a lost
    // response could not be retried safely after reload (especially with image
    // data that must never be pushed into localStorage quota).
    if (!await persistPendingChatCommand(command)) {
      markMessage(assistantId, {
        errorText: "This command was not sent because its durable recovery copy could not be saved. Check browser storage and try again.",
        state: "error",
      });
      setRunLabel(`${connectedLabel(workspaceMode)} · Request not sent`);
      return;
    }
    if (!turnOwnerRef.current.owns(ownerToken)) return;
    const controller = new AbortController();
    abortRef.current = controller;
    activeCommandIdRef.current = commandId;
    stopOutcomeRef.current = null;
    stopPendingRef.current = false;
    stopPendingCommandIdRef.current = null;
    setStopPending(false);
    safeStorageSet(commandStorageKey, commandId);
    finalReplyRef.current = "";
    replyTerminalRef.current = false;
    lastFrameRef.current = nowMillis();
    setStalled(false);
    stopSpeaking();
    setTurnAnnouncement("");
    setIsRunning(true);
    setRunSeconds(0);
    setStreamingId(assistantId);
    setActiveTool(null);
    setPinnedToBottom(true);
    setShowJumpButton(false);
    setFreshBelow(false);
    onRunningChange?.(true, conversationId, runObserverId);
    setRunLabel("Starting the agent");
    const startedAt = Date.now();
    progressRef.current = initialRuntimeProgress(startedAt);
    setProgress(progressRef.current);
    setProgressNow(startedAt);
    setShowProgress(true);

    // onAssistantTurnEnd means "a reply actually landed" — same bar the resume
    // path already holds itself to (it only fires the callback `if (answer)`).
    // A stopped or errored turn must not trip it.
    let turnSucceeded = false;
    let preserveCommand = false;
    try {
      const response = await fetch("/api/hermes/chat", {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => undefined) as {
          blockingCommandId?: unknown;
          error?: string;
          state?: unknown;
        } | undefined;
        const blockingCommandId = typeof body?.blockingCommandId === "string"
          ? body.blockingCommandId
          : undefined;
        const responseState = typeof body?.state === "string" ? body.state : undefined;
        if (responseState === "identity_changed") {
          window.location.reload();
          throw new ChatPostError(
            errorMessage(body),
            response.status,
            responseState,
          );
        }
        if (response.status === 409 && responseState === "uncertain" && blockingCommandId) {
          activeCommandIdRef.current = blockingCommandId;
          safeStorageSet(commandStorageKey, blockingCommandId);
          // This exact POST was authoritatively rejected by the predecessor
          // barrier. Its envelope is no longer pending; the blocking command
          // (which may have its own older envelope) is now the one to review.
          void deletePendingChatCommand(commandId);
          markMessage(assistantId, { commandId: blockingCommandId });
        }
        throw new ChatPostError(
          errorMessage(body),
          response.status,
          responseState,
          blockingCommandId,
        );
      }

      await consumeRuntimeSse<RuntimeEventPayload>(response, (runtimeEvent) =>
        handleRuntimeEvent(assistantId, runtimeEvent, command.userMessage.content)
      );

      if (!replyTerminalRef.current) {
        throw new Error("The stream ended before the terminal assistant frame arrived.");
      }

      if (payload.goalMode) {
        const status = goalStatus(finalReplyRef.current);
        const visibleReply = withoutGoalStatus(finalReplyRef.current);
        finalReplyRef.current = visibleReply;
        markMessage(assistantId, { content: visibleReply });
        if (status !== "complete") {
          throw new Error(status === "blocked"
            ? "Goal Mode reported that this run is blocked."
            : "Goal Mode ended without an explicit completion status.");
        }
      }

      if (!finalReplyRef.current) {
        // The stream closed cleanly but carried no reply — a dropped
        // connection or an upstream that gave up silently. This used to leave
        // an empty bubble that the renderer then dropped, so the person saw
        // "no reply" with no explanation and no way to retry.
        throw new Error("The stream ended before an exact reply arrived.");
      }

      // Runtime terminal frames prove only that the agent emitted a reply. The
      // server closes this stream after committing the command ledger, so the
      // command-specific GET is the authoritative success gate (and replaces
      // the streamed copy with the exact durable answer).
      setShowProgress(false);
      setRunLabel("Verifying the saved reply…");
      const resolution = await waitForCommandResolution(commandId, controller.signal);
      const rendered = renderCommandResolution(assistantId, resolution);
      turnSucceeded = rendered.turnSucceeded;
      preserveCommand = rendered.preserveCommand;
    } catch (error) {
      turnSucceeded = false;
      const blockedByEarlierUncertain = error instanceof ChatPostError &&
        error.status === 409 &&
        error.state === "uncertain" &&
        Boolean(error.blockingCommandId);
      if (blockedByEarlierUncertain) {
        const rendered = renderCommandResolution(assistantId, { kind: "uncertain" });
        preserveCommand = rendered.preserveCommand;
      } else {
        setShowProgress(false);
        setRunLabel("Checking the exact outcome…");
        try {
          const reconciled = await reconcileAfterInterruption(commandId, controller.signal);
          const rendered = renderCommandResolution(assistantId, reconciled);
          turnSucceeded = rendered.turnSucceeded;
          preserveCommand = rendered.preserveCommand;
        } catch (reconcileError) {
          const failure = reconcileError instanceof Error
            ? reconcileError.message
            : "The command status could not be verified.";
          markMessage(assistantId, {
            errorText: `${failure} Do not run this command again until you have checked its external effects.`,
            state: "result-unavailable",
          });
          preserveCommand = true;
          setRuntimeState("disconnected");
          onRuntimeStateChange?.("disconnected");
          setRunLabel("Command status unavailable · do not retry");
        }
      }
    } finally {
      const stillOwnsTurn = turnOwnerRef.current.owns(ownerToken);
      if (stillOwnsTurn) {
        abortRef.current = null;
        setShowProgress(false);
        setIsRunning(false);
        setStreamingId(null);
        setActiveTool(null);
      }
      finalizeToolTimeline(assistantId);
      finalizeChatUiParts(assistantId);
      if (stillOwnsTurn) {
        onRunningChange?.(false, conversationId, runObserverId);
        if (turnSucceeded) {
          onAssistantTurnEnd?.(conversationId);
          if (finalReplyRef.current) onReplyPreview?.(finalReplyRef.current, conversationId);
        }
      }
      if (!preserveCommand) {
        removeDurableCommand(commandStorageKey, commandId);
        if (activeCommandIdRef.current === commandId) activeCommandIdRef.current = null;
      }
      // Hand focus back to the input when the person hasn't moved it elsewhere
      // (the textarea was disabled during the run, so focus fell to <body>).
      if (stillOwnsTurn) {
        const hadFocusFallthrough = document.activeElement === document.body;
        setTimeout(() => {
          if (hadFocusFallthrough && document.activeElement === document.body) {
            textareaRef.current?.focus();
          }
        }, 0);
      }
    }
  }

  async function send(message: string, outgoingAttachments: ChatAttachment[], continuationId?: string) {
    if ((!message && outgoingAttachments.length === 0) || isRunning || hasUnresolvedCommand) return;
    if (message.length > 20_000) {
      toast.error("Messages can be at most 20,000 characters.");
      return;
    }
    const ownerToken = turnOwnerRef.current.acquire();
    if (ownerToken === null) return;
    try {
      stopDictation();
      setEditingNote(null);

      // Best-effort cross-tab guard: if another tab already holds a live stream
      // for this conversation, don't start a second one from here.
      if (channelRef.current) {
        const busyElsewhere = await claimConversation(channelRef.current, conversationId);
        if (busyElsewhere) {
          toast.error("Saad is already answering this conversation in another tab.");
          return;
        }
        if (!turnOwnerRef.current.owns(ownerToken)) return;
      }

      const requestMessage = message || `Please review ${outgoingAttachments.map((item) => item.name).join(", ")}.`;

      const assistantId = crypto.randomUUID();
      const commandId = continuationId ?? crypto.randomUUID();
      const userMessageId = crypto.randomUUID();
      const requestModel = !continuationId && selectedModel
        ? { id: selectedModel.id, ...(selectedModel.provider ? { provider: selectedModel.provider } : {}) }
        : null;
      const pendingCommand = createPendingChatCommand({
        agentId,
        assistantMessageId: assistantId,
        attachments: outgoingAttachments,
        commandId,
        conversationId,
        goalMode: continuationId ? false : goalMode,
        message: requestMessage,
        model: requestModel,
        recoveryPrincipal,
        title: continuationId ? "Approved action" : conversationTitle,
        userMessageId,
        workspaceMode,
      });
      setMessages((current) => [
        ...current,
        { attachments: outgoingAttachments, content: requestMessage, id: userMessageId, role: "user" },
        {
          commandId,
          content: "",
          goalMode: continuationId ? false : goalMode,
          id: assistantId,
          requestModel,
          role: "assistant",
        },
      ]);
      if (!continuationId) onConversationActivity?.({ conversationId, title: message || outgoingAttachments[0]?.name || "New conversation", workspaceMode });
      if (!continuationId) {
        setInput("");
        clearDraft();
        setAttachments([]);
      }
      await runTurn(pendingCommand, ownerToken);
    } finally {
      turnOwnerRef.current.release(ownerToken);
    }
  }

  function handleChatUiIntent(value: unknown) {
    const continuation = approvalContinuation(value, messages);
    if (continuation) {
      // Reuse the approval UUID in the server command ledger. Repeated clicks
      // and tabs reattach to the same command instead of running another write.
      if (messages.some((message) => message.commandId === continuation.commandId)) {
        toast.info("This approved action already has a continuation in this chat.");
        return;
      }
      if (isRunning || hasUnresolvedCommand) {
        if (!queuedApprovalRef.current.some((item) => item.commandId === continuation.commandId)) {
          queuedApprovalRef.current.push({ conversationId, commandId: continuation.commandId, value });
        }
        toast.info("Approval saved. This action will continue when the current turn finishes.");
        return;
      }
      void send(continuation.message, [], continuation.commandId);
      return;
    }
    if (value && typeof value === "object" && (value as { action?: unknown }).action === "approval.continue") {
      toast.error("Open the conversation that requested this action to continue it.");
      return;
    }
    const prompt = buildChatUiIntentPrompt(value);
    if (!prompt) {
      toast.error("This interactive action was rejected because its data is invalid or too large.");
      return;
    }
    if (isRunning || hasUnresolvedCommand) {
      const queued = input.trim() ? `${input.trim()}\n\n${prompt}` : prompt;
      if (queued.length > 20_000) {
        toast.error("The composer is full. Send or clear the current draft before using this action.");
        return;
      }
      setInput(queued);
      scheduleDraftSave(queued);
      textareaRef.current?.focus();
      toast.success("Interactive action added to the composer.");
      return;
    }
    void send(prompt, []);
  }

  // An errored command is terminal. Running it again is a new command with a
  // new id and an explicit repeated user message; retaining the failed turn in
  // the transcript makes potential repeated side effects visible.
  function retry(erroredAssistantId: string) {
    if (isRunning || hasUnresolvedCommand) return;
    const ownerToken = turnOwnerRef.current.acquire();
    if (ownerToken === null) return;
    const index = messages.findIndex((message) => message.id === erroredAssistantId);
    const question = messages[index - 1];
    if (!question || question.role !== "user") {
      turnOwnerRef.current.release(ownerToken);
      return;
    }
    const failedTurn = messages[index];
    const commandId = crypto.randomUUID();
    const nextAssistantId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();
    const runGoalMode = failedTurn?.goalMode ?? false;
    const pendingCommand = createPendingChatCommand({
      agentId,
      assistantMessageId: nextAssistantId,
      attachments: question.attachments ?? [],
      commandId,
      conversationId,
      goalMode: runGoalMode,
      message: question.content,
      model: failedTurn?.requestModel ?? null,
      recoveryPrincipal,
      title: conversationTitle,
      userMessageId,
      workspaceMode,
    });
    setMessages((current) => [
      ...current,
      { ...question, id: userMessageId, retry: true, state: undefined, errorText: undefined },
      {
        commandId,
        content: "",
        goalMode: runGoalMode,
        id: nextAssistantId,
        requestModel: failedTurn?.requestModel ?? null,
        role: "assistant",
      },
    ]);
    onConversationActivity?.({ conversationId, title: question.content, workspaceMode });
    void runTurn(pendingCommand, ownerToken)
      .finally(() => turnOwnerRef.current.release(ownerToken));
  }

  function stop() {
    stopTurnRef.current();
  }

  // Re-send the user message before the LAST assistant reply as a new turn.
  // Runtime sessions are append-only, so the repeat is a genuinely new
  // message — the transcript labels it "Retry" instead of pretending the
  // first answer never happened.
  function tryAgain() {
    if (isRunning || hasUnresolvedCommand) return;
    const ownerToken = turnOwnerRef.current.acquire();
    if (ownerToken === null) return;
    const question = lastAssistantIndex > 0 ? messages[lastAssistantIndex - 1] : undefined;
    if (!question || question.role !== "user") {
      turnOwnerRef.current.release(ownerToken);
      return;
    }
    const assistantId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();
    const requestModel = selectedModel
      ? { id: selectedModel.id, ...(selectedModel.provider ? { provider: selectedModel.provider } : {}) }
      : null;
    const pendingCommand = createPendingChatCommand({
      agentId,
      assistantMessageId: assistantId,
      attachments: question.attachments ?? [],
      commandId,
      conversationId,
      goalMode,
      message: question.content,
      model: requestModel,
      recoveryPrincipal,
      title: conversationTitle,
      userMessageId,
      workspaceMode,
    });
    setMessages((current) => [
      ...current,
      { ...question, id: userMessageId, retry: true, state: undefined, errorText: undefined },
      {
        commandId,
        content: "",
        goalMode,
        id: assistantId,
        requestModel,
        role: "assistant",
      },
    ]);
    onConversationActivity?.({ conversationId, title: question.content, workspaceMode });
    void runTurn(pendingCommand, ownerToken)
      .finally(() => turnOwnerRef.current.release(ownerToken));
  }

  // Load a sent message back into the composer. Attachments can't be
  // reconstructed from the transcript, so editing restores text only — the
  // chip above the input says both things.
  function editMessage(message: ChatMessage) {
    if (isRunning) return;
    setInput(message.content);
    scheduleDraftSave(message.content);
    setEditingNote({ hadAttachments: Boolean(message.attachments?.length) });
    textareaRef.current?.focus();
  }

  /** Steer: while a turn is live, the composer hands Saad a note it reads at
   *  its next step instead of starting a second turn. Delivery is confirmed
   *  by the runtime (upstream `AIAgent.steer`); a miss — the run finished
   *  first — comes back as a 409 and the note stays in the box to resend. */
  async function steer(text: string) {
    if (!text || steerPending) return;
    const commandId = activeCommandIdRef.current;
    if (!commandId) {
      toast.error("Nothing to steer yet. The runtime has not admitted this turn.");
      return;
    }
    if (text.length > 4_000) {
      toast.error("Steer notes can be at most 4,000 characters.");
      return;
    }
    setSteerPending(true);
    try {
      const response = await steerCommandRequest(
        { agentId, commandId, conversationId, recoveryPrincipal, workspaceMode },
        text,
      );
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) {
        toast.error(body.error || "Saad did not take the note.");
        return;
      }
      setInput("");
      scheduleDraftSave("");
      setTurnAnnouncement("Steer delivered; Saad reads it at its next step");
      toast.success("Delivered. Saad reads it at its next step.");
    } catch {
      toast.error("Saad did not take the note.");
    } finally {
      setSteerPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isRunning) {
      void steer(input.trim());
      return;
    }
    void send(input.trim(), attachments);
  }

  // Reattach by durable command id on every mount, including when the stored
  // transcript ends in a partial assistant message. Conversation-last polling
  // is retained only for pre-protocol turns that have no command id at all.
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    const storedValue = safeStorageGet(commandStorageKey);
    const localCommandId = isClientChatCommandId(storedValue) ? storedValue : null;
    if (storedValue && !localCommandId) safeStorageRemoveIfEqual(commandStorageKey, storedValue);
    const turnOwner = turnOwnerRef.current;
    const ownerToken = turnOwner.acquire();
    if (ownerToken === null) return;
    const priorCount = initialMessages.length;
    let preserveCommand = true;
    let succeeded = false;
    let recoveredCommandId: string | null = null;
    resumePendingRef.current = true;

    void (async () => {
      const scopeKey = pendingChatCommandScopeKey({
        agentId,
        conversationId,
        recoveryPrincipal,
        workspaceMode,
      });
      const pendingCommand = localCommandId
        ? await readPendingChatCommand(localCommandId, recoveryPrincipal)
        : await readPendingChatCommandForScope(scopeKey);
      if (disposed) return;
      if (pendingCommand && pendingCommand.scopeKey !== scopeKey) return;
      const commandId = pendingCommand?.commandId ?? localCommandId;
      recoveredCommandId = commandId;
      if (!commandId && !resumeAssistantId) return;
      if (commandId) {
        openedRef.current = true;
        safeStorageSet(commandStorageKey, commandId);
      }

      const lastInitialAssistant = initialMessages.at(-1)?.role === "assistant"
        ? initialMessages.at(-1)
        : undefined;
      let assistantId = resumeAssistantId ?? lastInitialAssistant?.id ?? pendingCommand?.assistantMessageId ?? crypto.randomUUID();

      if (pendingCommand) {
        const matchingUserIndex = initialMessages.findLastIndex((message) =>
          message.role === "user" && message.content === pendingCommand.userMessage.content
        );
        const followingAssistant = matchingUserIndex >= 0 && initialMessages[matchingUserIndex + 1]?.role === "assistant"
          ? initialMessages[matchingUserIndex + 1]
          : undefined;
        const commandAssistant = initialMessages.find((message) =>
          message.role === "assistant" && message.commandId === commandId
        );
        assistantId = resumeAssistantId ?? commandAssistant?.id ?? followingAssistant?.id ?? pendingCommand.assistantMessageId;
        const requestModel = pendingCommand.payload.model
          ? {
              id: pendingCommand.payload.model,
              ...(pendingCommand.payload.provider ? { provider: pendingCommand.payload.provider } : {}),
            }
          : null;
        setMessages((current) => {
          const userIndex = current.findLastIndex((message) =>
            message.role === "user" &&
            (message.id === pendingCommand.userMessage.id || message.content === pendingCommand.userMessage.content)
          );
          const assistantIndex = current.findIndex((message) =>
            message.role === "assistant" &&
            (message.id === assistantId || message.commandId === commandId)
          );
          const restoredUser: ChatMessage = {
            attachments: pendingCommand.userMessage.attachments,
            content: pendingCommand.userMessage.content,
            id: pendingCommand.userMessage.id,
            role: "user",
          };
          const restoredAssistant: ChatMessage = {
            commandId: pendingCommand.commandId,
            content: "",
            goalMode: pendingCommand.payload.goalMode,
            id: assistantId,
            requestModel,
            role: "assistant",
          };
          const next = [...current];
          if (userIndex >= 0) {
            next[userIndex] = { ...next[userIndex], attachments: pendingCommand.userMessage.attachments };
          } else if (assistantIndex < 0) {
            next.push(restoredUser);
          }
          if (assistantIndex >= 0) {
            next[assistantIndex] = {
              ...next[assistantIndex],
              commandId: pendingCommand.commandId,
              goalMode: pendingCommand.payload.goalMode,
              requestModel,
            };
          } else {
            next.push(restoredAssistant);
          }
          return next;
        });
      } else if (!lastInitialAssistant && !resumeAssistantId) {
        setMessages((current) => [
          ...current,
          { commandId: commandId ?? undefined, content: "", id: assistantId, role: "assistant" },
        ]);
      } else if (commandId) {
        markMessage(assistantId, { commandId });
      }
      abortRef.current = controller;
      activeCommandIdRef.current = commandId;
      stopOutcomeRef.current = null;
      setIsRunning(true);
      setRunSeconds(0);
      setStreamingId(assistantId);
      setRunLabel(commandId ? "Reconnecting to this run…" : "Checking earlier run…");
      onRunningChange?.(true, conversationId, runObserverId);

      preserveCommand = false;
      if (commandId) {
        try {
          const resolution = await reconcileAfterInterruption(commandId, controller.signal);
          if (disposed) return;
          const rendered = renderCommandResolution(assistantId, resolution);
          preserveCommand = rendered.preserveCommand;
          succeeded = rendered.turnSucceeded;
        } catch (error) {
          if (disposed) return;
          markMessage(assistantId, {
            errorText: `${error instanceof Error ? error.message : "Status unavailable."} Do not run it again until you have checked external effects.`,
            state: "result-unavailable",
          });
          preserveCommand = true;
        }
      } else {
        const deadline = nowMillis() + RESUME_POLL_TIMEOUT_MS;
        let pollDelayMs = RESUME_POLL_INTERVAL_MS;
        let answer = "";
        while (!controller.signal.aborted && nowMillis() < deadline) {
          await abortableDelay(pollDelayMs, controller.signal).catch(() => undefined);
          if (controller.signal.aborted || disposed) return;
          pollDelayMs = Math.min(pollDelayMs * 2, RESUME_POLL_MAX_INTERVAL_MS);
          try {
            const response = await fetch(
              `/api/hermes/conversations/${encodeURIComponent(conversationId)}?workspace=${workspaceMode}`
              + (agentId ? `&agent=${encodeURIComponent(agentId)}` : ""),
              { cache: "no-store", signal: controller.signal },
            );
            if (!response.ok) continue;
            const body = (await response.json()) as { messages?: ChatMessage[] };
            const latest = body.messages ?? [];
            const last = latest.at(-1);
            if (latest.length > priorCount && last?.role === "assistant" && last.content) {
              answer = last.content;
              break;
            }
          } catch {}
        }
        if (disposed) return;
        if (answer) {
          updateAssistant(assistantId, () => answer);
          setTurnAnnouncement("Saad replied");
          succeeded = true;
        } else {
          markMessage(assistantId, {
            errorText: "This pre-protocol run has no command id, so its exact outcome cannot be proven. Check external effects before trying it again.",
            state: "result-unavailable",
          });
          preserveCommand = true;
        }
      }
    })().finally(() => {
      const stillOwnsTurn = turnOwner.owns(ownerToken);
      if (stillOwnsTurn && !disposed) {
        resumePendingRef.current = false;
        setCommandRecoveryReady(true);
        abortRef.current = null;
        setShowProgress(false);
        setIsRunning(false);
        setStreamingId(null);
        setActiveTool(null);
        if (!preserveCommand) {
          activeCommandIdRef.current = null;
          if (recoveredCommandId) removeDurableCommand(commandStorageKey, recoveredCommandId);
        }
        onRunningChange?.(false, conversationId, runObserverId);
        if (succeeded) {
          onAssistantTurnEnd?.(conversationId);
          if (finalReplyRef.current) onReplyPreview?.(finalReplyRef.current, conversationId);
        }
      }
      turnOwner.release(ownerToken);
    });

    return () => {
      const observingRecovery = turnOwner.owns(ownerToken);
      disposed = true;
      controller.abort();
      turnOwner.release(ownerToken);
      // Detaching this read-only observer must not leave a permanent Working
      // badge, or clear a separate original stream still tracking the same run.
      if (observingRecovery) onRunningChange?.(false, conversationId, runObserverId);
    };
    // Mount-only: the transcript this decides on is the one the surface opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, recoveryPrincipal]);

  // The opening turn belongs to Hermes, so the page can hand it an invocation
  // instead of scripting the first question itself. This effect deliberately
  // follows command recovery: an active stored command always wins over an
  // initial prompt, even with no BroadcastChannel support.
  useEffect(() => {
    if (
      !initialPrompt ||
      !commandRecoveryReady ||
      openedRef.current ||
      initialMessages.length > 0 ||
      safeStorageGet(commandStorageKey) ||
      resumePendingRef.current
    ) return;
    openedRef.current = true;
    void send(initialPrompt, []);
    // send() closes over state that is stable for this first call only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commandRecoveryReady, initialPrompt]);

  // One validation core for every intake path — picker, paste, and drop all
  // land here, so the limits and their error copy can never drift apart.
  async function addFiles(incoming: File[]) {
    if (incoming.length === 0) return;
    if (isRunning) {
      // Same rule as the disabled paperclip: no attaching mid-run.
      setAttachmentError("Wait for Saad to finish before attaching images.");
      return;
    }
    setAttachmentError(null);
    const allowed = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    if (incoming.some((file) => !allowed.has(file.type))) {
      setAttachmentError("Use PNG, JPEG, WebP, or GIF images.");
      return;
    }
    const room = Math.max(0, 3 - attachments.length);
    if (incoming.length > room) {
      // Report the cap instead of silently truncating the selection.
      setAttachmentError("Up to 3 images per message.");
      if (room === 0) return;
    }
    const files = incoming.slice(0, room);
    const oversized = files.find((file) => file.size > 3_000_000);
    if (oversized) {
      // Name the offender — "an image is too big" sends people re-trying all three.
      setAttachmentError(`"${oversized.name}" is over 3 MB.`);
      return;
    }
    const currentBytes = attachments.reduce((total, item) => total + item.size, 0);
    if (currentBytes + files.reduce((total, file) => total + file.size, 0) > 4_000_000) {
      setAttachmentError("Images can be up to 3 MB each and 4 MB total.");
      return;
    }
    const next = await Promise.all(files.map(async (file): Promise<ChatAttachment> => ({
      dataUrl: await readFileAsDataUrl(file),
      id: crypto.randomUUID(),
      kind: "image",
      mimeType: file.type,
      name: file.name || "image",
      size: file.size,
    })));
    setAttachments((current) => [...current, ...next]);
  }

  async function addAttachments(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    await addFiles(files);
  }

  // Screenshot-paste: pull files off the clipboard and route them through the
  // same validation as the picker. Text pastes fall through untouched.
  function handlePaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  }

  // Drag-and-drop over the whole chat surface. The depth counter debounces
  // dragenter/dragleave pairs fired while crossing child elements, so the
  // overlay doesn't flicker.
  function isFileDrag(event: DragEvent<HTMLDivElement>) {
    return Array.from(event.dataTransfer?.types ?? []).includes("Files");
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!isFileDrag(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    void addFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  // ---- Voice: push-to-talk dictation (browser SpeechRecognition) ----
  // stopDictation is declared above send(), which calls it.
  function startDictation() {
    const Recognition = getSpeechRecognition();
    if (!Recognition || isRunning) return;
    stopSpeaking();
    const recognition = new Recognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    dictationBaseRef.current = input.length > 0 && !/\s$/.test(input) ? `${input} ` : input;
    recognition.onresult = (event) => {
      let transcript = "";
      for (let index = 0; index < event.results.length; index += 1) {
        transcript += event.results[index][0].transcript;
      }
      const next = dictationBaseRef.current + transcript;
      setInput(next);
      scheduleDraftSave(next);
    };
    recognition.onerror = (event) => {
      stopDictation();
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        toast.error("Microphone access was blocked — allow it in your browser to dictate.");
      } else if (event.error !== "aborted" && event.error !== "no-speech") {
        toast.error("Dictation stopped unexpectedly.");
      }
    };
    recognition.onend = () => {
      // The engine ends itself after silence; reflect that in the button.
      clearTimeout(dictationTimerRef.current);
      recognitionRef.current = null;
      setIsDictating(false);
    };
    recognitionRef.current = recognition;
    setIsDictating(true);
    try {
      recognition.start();
    } catch {
      stopDictation();
      toast.error("Microphone unavailable in this browser.");
      return;
    }
    // Hard cap so a forgotten hot mic can't run indefinitely.
    dictationTimerRef.current = setTimeout(stopDictation, 120_000);
  }

  function toggleDictation() {
    if (isDictating) stopDictation();
    else startDictation();
  }

  function toggleSpeakReplies() {
    setSpeakReplies((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(speakKey, String(next));
      } catch {
        // best-effort preference.
      }
      if (!next) stopSpeaking();
      return next;
    });
  }

  function removeAttachment(id: string) {
    setAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentError(null);
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  // "Try again" belongs to the last assistant reply only — re-rolling an
  // answer from the middle of the transcript would fork the conversation.
  const lastAssistantId = lastAssistantIndex >= 0 ? messages[lastAssistantIndex].id : null;

  return (
    <div
      className="hermes-chat hermes-chat-full"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      <div className="runtime-line" data-running={isRunning} data-state={runtimeState} aria-live="polite">
        {isRunning ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : <Cloud aria-hidden="true" size={14} />}
        <span>{isRunning && showProgress && !stopPending ? runtimeProgressLabel(progress, progressNow) : runClock ? `${runLabel} (${runClock})` : runLabel}</span>
        {isRunning && Object.keys(progress.browserActions).length > 0 ? <small>{Object.keys(progress.browserActions).length} browser actions · {Object.values(progress.browserActions).filter((phase) => phase === "completed").length} completed</small> : null}
      </div>
      {/* Turn lifecycle for screen readers. The transcript is deliberately NOT
          a live region — announcing every streamed delta reads a reply out one
          word at a time; this single status line replaces that. */}
      <div aria-live="polite" className="sr-only" role="status">{turnAnnouncement}</div>
      {workspaceMode === "personal" && (!agentId || browserAgentId) ? <BrowserLiveDock agentId={browserAgentId} actionIds={Object.keys(progress.browserActions)} onContinue={draft => { const next = input ? `${input}\n\n${draft}` : draft; setInput(next); scheduleDraftSave(next); textareaRef.current?.focus(); }} /> : null}
      {dragActive ? (
        <div aria-hidden="true" className="composer-drop-overlay">
          <Paperclip size={24} />
          Drop images to attach
        </div>
      ) : null}

      {hasTranscript || reviewApprovals ? (
        <div className="chat-transcript-shell">
          <div className="chat-transcript chat-transcript-full" ref={transcriptRef}>
            {messages.map((message) => {
              const isStreamingThis = isRunning && message.id === streamingId;
              return (
                <MessageRow
                  activeTool={isStreamingThis ? activeTool : null}
                  conversationId={conversationId}
                  handlers={rowHandlers}
                  hasUnresolvedCommand={hasUnresolvedCommand}
                  isLastAssistant={message.id === lastAssistantId}
                  isRunning={isRunning}
                  isStreamingThis={isStreamingThis}
                  key={message.id}
                  message={message}
                  stalled={isStreamingThis && stalled}
                  progressLabel={isStreamingThis ? stopPending ? "Confirming Stop…" : showProgress ? runtimeProgressLabel(progress, progressNow) : runLabel : null}
                />
              );
            })}
            <ConversationApprovals conversationId={conversationId} messages={messages} workspaceMode={workspaceMode} onIntent={rowHandlers.onChatUiIntent} />
            <div aria-hidden="true" ref={transcriptEndRef} />
          </div>
          {showJumpButton ? (
            // "New messages" only when content arrived while scrolled away;
            // otherwise it is just a way back down and says so.
            <button
              aria-label={freshBelow ? "Jump to new messages" : "Scroll to latest message"}
              className="jump-to-latest"
              data-fresh={freshBelow}
              onClick={jumpToLatest}
              type="button"
            >
              {freshBelow ? <span aria-hidden="true" className="jump-pill-dot" /> : null}
              <ArrowDown aria-hidden="true" size={15} />
              {freshBelow ? "New messages" : "Scroll to latest"}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="chat-transcript-shell">
          <div className="chat-transcript chat-transcript-full">
        <div className="chat-empty-state" style={{ minHeight: "min-content" }}>
          <SaadMascot priority size="hero" state="welcome" />
          <h2>{emptyTitle ?? (firstName ? `How can I help, ${firstName}?` : "How can I help?")}</h2>
          <p className="chat-empty-description">{workspaceMode === "company" ? "Explore company knowledge, investigate a question, or move a project forward." : "Bring a question, a rough idea, or something you want to get done."}</p>
          <div className="suggestion-chips">
            {suggestions.map((suggestion, index) => (
              <button
                className="suggestion-chip ui-rise"
                key={suggestion}
                onClick={() => applySuggestion(suggestion)}
                style={{ "--i": index } as CSSProperties}
                type="button"
              >
                {suggestion}
              </button>
            ))}
          </div>
        </div>
        <ConversationApprovals conversationId={conversationId} messages={messages} workspaceMode={workspaceMode} onIntent={rowHandlers.onChatUiIntent} />
          </div>
        </div>
      )}

      <form className="composer composer-rich" onSubmit={submit}>
        {attachments.length > 0 ? (
          <div className="composer-attachments">
            {attachments.map((attachment) => (
              <div className="composer-attachment ui-pill" key={attachment.id}>
                <Image alt="" height={31} src={attachment.dataUrl} unoptimized width={31} />
                <span>{attachment.name}</span>
                <button aria-label={`Remove ${attachment.name}`} onClick={() => removeAttachment(attachment.id)} type="button"><X size={13} /></button>
              </div>
            ))}
          </div>
        ) : null}
        {editingNote ? (
          <div className="composer-editing-note">
            <span>
              Editing will send as a new message
              {editingNote.hadAttachments ? " — attachments aren't restored" : ""}
            </span>
            <button aria-label="Dismiss editing note" onClick={() => setEditingNote(null)} type="button">
              <X aria-hidden="true" size={12} />
            </button>
          </div>
        ) : null}
        <div className="composer-input-row">
          <input accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" multiple onChange={addAttachments} ref={fileInputRef} type="file" />
          <div className="composer-tools-left">
            <button aria-label="Add images" className="composer-tool" disabled={isRunning || hasUnresolvedCommand || attachments.length >= 3} onClick={() => fileInputRef.current?.click()} type="button">
              <Paperclip aria-hidden="true" size={19} />
            </button>
            <button
              aria-label={goalMode ? "Disable Goal Mode" : "Enable Goal Mode"}
              aria-pressed={goalMode}
              className="composer-tool composer-goal"
              disabled={isRunning || hasUnresolvedCommand}
              onClick={() => {
                const next = !goalMode;
                setGoalMode(next);
                try {
                  window.localStorage.setItem(goalModeStorageKey, String(next));
                } catch {
                  // best-effort preference.
                }
              }}
              title="Goal Mode keeps working within bounded runtime limits and requires an explicit completion check"
              type="button"
            >
              <Target aria-hidden="true" size={17} />
              <span>Goal</span>
            </button>
            {voiceSupport.dictate ? (
              <button
                aria-label={isDictating ? "Stop dictating" : "Dictate"}
                aria-pressed={isDictating}
                className="composer-tool composer-voice"
                data-recording={isDictating}
                disabled={isRunning || hasUnresolvedCommand}
                onClick={toggleDictation}
                title="Dictate — transcribed by your browser, reviewed before sending"
                type="button"
              >
                <Mic aria-hidden="true" size={19} />
              </button>
            ) : null}
          </div>
          <textarea
            aria-label="Ask Saad"
            autoComplete="off"
            disabled={hasUnresolvedCommand || (isRunning && stopPending)}
            name="message"
            onChange={(event) => {
              setInput(event.target.value);
              scheduleDraftSave(event.target.value);
            }}
            onKeyDown={handleComposerKeyDown}
            onPaste={handlePaste}
            placeholder={isDictating ? "Listening…" : isRunning ? "Steer Saad" : placeholder}
            ref={textareaRef}
            rows={1}
            value={input}
          />
          <div className="composer-tools-right">
            {voiceSupport.speak ? (
              <button
                aria-label={speakReplies ? "Stop reading replies aloud" : "Read replies aloud"}
                aria-pressed={speakReplies}
                className="composer-tool composer-speak"
                onClick={toggleSpeakReplies}
                title={speakReplies ? "Replies are read aloud in this conversation" : "Read replies aloud in this conversation"}
                type="button"
              >
                {speakReplies ? <Volume2 aria-hidden="true" size={17} /> : <VolumeX aria-hidden="true" size={17} />}
              </button>
            ) : null}
            {isRunning ? (
              <>
                <button
                  className="composer-send composer-steer"
                  disabled={steerPending || stopPending || !input.trim()}
                  type="submit"
                  aria-label="Steer"
                  title="Hand Saad a note it reads at its next step, without stopping"
                >
                  {steerPending
                    ? <LoaderCircle aria-hidden="true" className="spin" size={15} />
                    : <Navigation aria-hidden="true" size={16} />}
                </button>
                <button
                  className="composer-send composer-stop"
                  disabled={stopPending}
                  onClick={stop}
                  type="button"
                  aria-label={stopPending ? "Confirming stop" : "Request stop"}
                >
                  {stopPending
                    ? <LoaderCircle aria-hidden="true" className="spin" size={15} />
                    : <Square aria-hidden="true" size={15} />}
                </button>
              </>
            ) : (
              <button className="composer-send" disabled={hasUnresolvedCommand || (!input.trim() && attachments.length === 0)} type="submit" aria-label="Send">
                <ArrowUp aria-hidden="true" size={18} />
              </button>
            )}
          </div>
        </div>
        {attachmentError ? <span className="composer-error" role="alert">{attachmentError}</span> : null}
      </form>
      <p className="composer-disclaimer">Saad can make mistakes. Check important things.</p>
    </div>
  );
}
