"use client";

import "../app/styles/chat-sweep.css";
import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "./workspace-experience.module.css";
import { ConversationActions } from "@/components/conversation-actions";
import {
  Bot,
  Building2,
  ChevronLeft,
  ArrowLeft,
  Cpu,
  LoaderCircle,
  Network,
  PanelLeft,
  Plus,
  Search,
  Settings2,
  Users,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  type ChatMessage,
  draftKeyFor,
  HermesComposer,
  type HermesComposerHandle,
  seedDraft,
  type WorkspaceMode,
} from "@/components/hermes-composer";
import { ChatNavigation } from "@/lib/chat-navigation";
import { openChatChannel, type ChatChannel } from "@/lib/chat-broadcast";
import { conversationToMarkdown, downloadTextFile, exportFileName } from "@/lib/chat-export";
import { RelativeTime } from "@/lib/format-time";
import type { RuntimeConversationSummary } from "@/lib/hermes/runtime-queue";
import type { SharedProjectSummary } from "@/lib/hermes/shared-projects";
import { toast } from "sonner";
import { SlackLogo, TelegramLogo } from "@/components/brand-logos";
import { FirstReplyCard } from "@/components/celebration";
import { ChatHistorySkeleton } from "@/components/chat-history-skeleton";
import { ConversationShareDialog } from "@/components/conversation-share-dialog";
import { LearningProposalsCard } from "@/components/learning-proposals-card";
import { SaadMascot } from "@/components/saad-mascot";
import { SharedProjectView } from "@/components/shared-project-view";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import type { ChatModelOption } from "@/lib/hermes/chat-model-options";
import { chatUiBrowserStorage, clearChatUiConversation } from "@/lib/hermes/chat-ui-storage";
import { officeChatHref } from "@/lib/office-chat-target";

type ChatHubProps = {
  /** When set, the rail header shows a back arrow to this destination — the
   *  agent surfaces link back to the agent directory. */
  backHref?: string;
  /** Direct-chat agent: conversation reads/writes route to the agent's own
   *  profile, and the composer targets it. Omit for the workspace default
   *  (My Saad / Ask Stack). */
  agentId?: string;
  /** Browser installation scope can differ from legacy runtime routing. */
  browserAgentId?: string;
  /** New conversation ids carry this prefix so the agent's resume loader can
   *  find them again (agent-<uuid>-). Also scopes the background poll to this
   *  surface's own conversations. */
  conversationIdPrefix?: string;
  /** Names the runtime session when this conversation is created, so the
   *  sidebar entry reads as the surface's label rather than the seed. */
  conversationTitle?: string;
  firstName?: string;
  initialConversationId: string;
  /** From ?conversation= on load: the conversation to open on mount, so a
   *  reloaded or shared link lands on it instead of a blank new chat. */
  initialSelectedConversationId?: string;
  /** Sent once, on mount, before the person types anything — the agent
   *  surfaces open with an instruction to Hermes. */
  initialPrompt?: string;
  deliveredProjects: SharedProjectSummary[];
  /** Pre-seeds the composer draft for the initial conversation (the
   *  `/home?prefill=` deep link from the Knowledge Library). */
  initialDraft?: string;
  initialConversations: RuntimeConversationSummary[];
  /** Models the header switcher offers for this workspace. Company workspace
   *  gets the company catalog only; My Saad adds the member's own BYOK models. */
  modelOptions: ChatModelOption[];
  /** Server-authenticated organization+user browser-recovery namespace. */
  recoveryPrincipal: string;
  /** Agent metadata may change in chat. Refresh its server-rendered header
   * after a successful turn while preserving the active client transcript. */
  refreshOnAssistantTurnEnd?: boolean;
  /** Optional actions rendered next to the model switcher — e.g. the agent
   *  page's Browser drawer trigger. Absent on the plain workspaces. */
  headerActions?: ReactNode;
  /** Suggestion chips for the composer; agent surfaces pass agent-specific
   *  ones. Absent = the workspace default set. */
  suggestions?: string[];
  surfaceLabel: string;
  workspaceMode: WorkspaceMode;
};

// Grounded in what the company runtime can actually read (Intercom, GitHub,
// Notion, the Stack replica) — never email or calendar, which it has no access
// to. The personal composer keeps its own defaults.
const COMPANY_SUGGESTIONS = [
  "What does Stack know about our settlement flows?",
  "Summarize this week's Intercom conversations",
  "Find the latest Notion doc on corridor pricing",
  "Who owns the Lagos corridor rollout?",
];

const RAIL_COLLAPSED_KEY = "hermes-rail-collapsed";
const RAIL_WIDTH_KEY = "hermes-rail-width";
const RAIL_WIDTH_DEFAULT = 260;
const RAIL_WIDTH_MIN = 200;
const RAIL_WIDTH_MAX = 460;
const RAIL_WIDTH_STEP = 16;

function clampRailWidth(width: number) {
  if (!Number.isFinite(width)) return RAIL_WIDTH_DEFAULT;
  return Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(width)));
}

type ConversationGroup = "Today" | "Yesterday" | "Previous 7 Days" | "Older";
const GROUP_ORDER: ConversationGroup[] = ["Today", "Yesterday", "Previous 7 Days", "Older"];

function groupForDate(updatedAt: string): ConversationGroup {
  const value = new Date(updatedAt);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfYesterday = new Date(startOfToday);
  startOfYesterday.setDate(startOfYesterday.getDate() - 1);
  const sevenDaysAgo = new Date(startOfToday);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  if (value >= startOfToday) return "Today";
  if (value >= startOfYesterday) return "Yesterday";
  if (value >= sevenDaysAgo) return "Previous 7 Days";
  return "Older";
}

function groupConversations(conversations: RuntimeConversationSummary[]) {
  const sorted = [...conversations].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  const groups = new Map<ConversationGroup, RuntimeConversationSummary[]>();
  for (const conversation of sorted) {
    const group = groupForDate(conversation.updatedAt);
    const bucket = groups.get(group);
    if (bucket) bucket.push(conversation);
    else groups.set(group, [conversation]);
  }
  return groups;
}

const SEEN_KEY_PREFIX = "hermes-seen-";
const MODEL_STORAGE_PREFIX = "hermes-chat-model:";
const POLL_INTERVAL_MS = 20_000;

function modelStorageKey(
  recoveryPrincipal: string,
  workspaceMode: WorkspaceMode,
  conversationId: string,
) {
  return `${MODEL_STORAGE_PREFIX}${recoveryPrincipal}:${workspaceMode}:${conversationId}`;
}

/** Compact header model picker: Auto (runtime default) or one of the offered
 *  models. The choice is per-conversation and sent with every turn, so Auto
 *  stays reversible and an old conversation reopens on the model it used. */
function ChatModelSwitcher({
  options,
  selectedId,
  onSelect,
}: {
  options: ChatModelOption[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const selected = options.find((option) => option.id === selectedId) ?? null;
  const companyOptions = options.filter((option) => option.source === "company");
  const personalOptions = options.filter((option) => option.source === "personal");

  return (
    <div className="chat-model-switch" ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        className="chat-model-switch-button"
        onClick={() => setOpen((current) => !current)}
        title="Model for this conversation — applies to the next message"
        type="button"
      >
        <Cpu aria-hidden="true" size={14} />
        <span>{selected ? selected.label : "Auto"}</span>
        <span aria-hidden="true" className="chat-model-switch-caret">▾</span>
      </button>
      {open ? (
        <div aria-label="Choose a model" className="chat-model-switch-menu" role="listbox">
          <button
            aria-selected={selectedId === null}
            className="chat-model-switch-item"
            onClick={() => { setOpen(false); onSelect(null); }}
            role="option"
            type="button"
          >
            <span>Auto</span>
            <small>Follow the workspace default</small>
          </button>
          {companyOptions.length > 0 ? (
            <div className="chat-model-switch-group">
              <span className="chat-model-switch-group-label">Company</span>
              {companyOptions.map((option) => (
                <button
                  aria-selected={option.id === selectedId}
                  className="chat-model-switch-item"
                  key={option.id}
                  onClick={() => { setOpen(false); onSelect(option.id); }}
                  role="option"
                  type="button"
                >
                  <span>{option.label}</span>
                  <small>{option.note}</small>
                </button>
              ))}
            </div>
          ) : null}
          {personalOptions.length > 0 ? (
            <div className="chat-model-switch-group">
              <span className="chat-model-switch-group-label">Your models</span>
              {personalOptions.map((option) => (
                <button
                  aria-selected={option.id === selectedId}
                  className="chat-model-switch-item"
                  key={`${option.provider}:${option.id}`}
                  onClick={() => { setOpen(false); onSelect(option.id); }}
                  role="option"
                  type="button"
                >
                  <span>{option.label}</span>
                  <small>{option.note ? `${option.note} · your key` : "Your key"}</small>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function isNewer(candidate: string, baseline?: string): boolean {
  if (!baseline) return true;
  return new Date(candidate).getTime() > new Date(baseline).getTime();
}

// The 20s poll is authoritative (it reflects Slack replies and other writers),
// so incoming rows overwrite local copies; any conversation known only to this
// tab survives the merge. Newest-first ordering matches the date grouping.
function mergeConversations(
  current: RuntimeConversationSummary[],
  incoming: RuntimeConversationSummary[],
): RuntimeConversationSummary[] {
  const byId = new Map(current.map((conversation) => [conversation.conversationId, conversation]));
  for (const conversation of incoming) {
    // The background refresh comes from the runtime and doesn't know Slack
    // permalinks (server-attached at first render) — keep the one we have.
    const existing = byId.get(conversation.conversationId);
    byId.set(
      conversation.conversationId,
      existing?.slackLink && !conversation.slackLink
        ? { ...conversation, slackLink: existing.slackLink }
        : conversation,
    );
  }
  return [...byId.values()].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
}

function replaceConversationUrl(conversationId: string | null, workspaceMode: WorkspaceMode) {
  const url = new URL(window.location.href);
  if (conversationId) url.searchParams.set("conversation", conversationId);
  else url.searchParams.delete("conversation");
  const browserTask = url.searchParams.get("browserTask");
  if (browserTask && !conversationId?.endsWith(browserTask)) {
    url.searchParams.delete("browserTask");
    url.searchParams.delete("prefill");
  }
  url.searchParams.set("workspace", workspaceMode);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

export function ChatHub({
  backHref,
  agentId,
  browserAgentId,
  conversationIdPrefix,
  conversationTitle,
  deliveredProjects,
  firstName,
  initialConversationId,
  initialDraft,
  initialPrompt,
  initialSelectedConversationId,
  initialConversations,
  headerActions,
  modelOptions,
  recoveryPrincipal,
  refreshOnAssistantTurnEnd = false,
  suggestions,
  surfaceLabel,
  workspaceMode,
}: ChatHubProps) {
  const router = useRouter();
  const [conversations, setConversations] = useState(initialConversations);
  const [conversationId, setConversationId] = useState(initialConversationId);
  // Seed the `/home?prefill=` deep-link draft during the first render, before
  // the composer's mount effect hydrates drafts from localStorage (children
  // mount before parents effect-wise, so a parent effect would be too late).
  // persistDraft is try/catch'd, so the SSR pass is a harmless no-op.
  useState(() => {
    const seed = initialDraft?.trim();
    if (seed) seedDraft(recoveryPrincipal, workspaceMode, initialConversationId, seed.slice(0, 500));
    return null;
  });
  useEffect(() => {
    // Consume only the prompt after seeding. Keep the task identity so reload
    // recovers edits to this unsent draft instead of opening another chat.
    const url = new URL(window.location.href);
    if (!url.searchParams.has("browserTask")) return;
    url.searchParams.delete("prefill");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [selectedConversation, setSelectedConversation] = useState<string | null>(null);
  // Per-conversation model override from the header switcher; null = Auto
  // (the runtime/workspace default). Read from localStorage on conversation
  // switch; sent with every turn so the choice is reversible.
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [runningConversations, setRunningConversations] = useState<Set<string>>(() => new Set());
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [railWidth, setRailWidth] = useState(RAIL_WIDTH_DEFAULT);
  const [railResizing, setRailResizing] = useState(false);
  const hubRef = useRef<HTMLDivElement>(null);
  const railWidthRef = useRef(RAIL_WIDTH_DEFAULT);
  // Loaded transcripts, kept for the session so reopening a conversation is
  // instant instead of a ~500ms loopback round-trip every time. Refreshed in
  // the background on open (stale-while-revalidate); a send/receive keeps the
  // live composer authoritative, so this only serves navigation.
  const [navigation] = useState(() => new ChatNavigation<ChatMessage[]>(initialConversationId));
  // Mirrors selectedConversation for the background refresh to read without a
  // stale closure, so it never writes one conversation's messages over another's.
  const selectedConversationRef = useRef<string | null>(null);
  // A delivered project is a Postgres-backed copy, not a container-backed
  // conversation. Selecting one swaps the composer for a read-only view rather
  // than pretending it can be continued — it cannot, until phase 2.
  const [openProject, setOpenProject] = useState<SharedProjectSummary | null>(null);
  const [shareTarget, setShareTarget] = useState<RuntimeConversationSummary | null>(null);
  const [draftIds, setDraftIds] = useState<Set<string>>(() => new Set());
  const [lastSeen, setLastSeen] = useState<Record<string, string>>({});
  // False until the mount seed effect has read localStorage; gates the unread
  // affordance so a fresh load never flashes every row as unread.
  const [hydrated, setHydrated] = useState(false);
  // Rail search: client-side over the loaded list (runtime caps it at 200, so
  // no server round-trip). Source chips narrow further when >1 source exists.
  const [searchQuery, setSearchQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "slack" | "agent">("all");
  // "⌘⇧" vs "Ctrl+Shift+" — resolved after mount so SSR and first paint agree.
  const [shortcutModifier, setShortcutModifier] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const composerApiRef = useRef<HermesComposerHandle | null>(null);
  const channelRef = useRef<ChatChannel | null>(null);

  // Trips once a run finishes so the one-time first-reply celebration can
  // mount under a *completed* reply, never a streaming one. Driven by the
  // composer's onAssistantTurnEnd, which only fires on a genuine landed
  // reply (never on stop/error, and — unlike a running→not-running edge
  // detector — it also fires when a restored run finishes).
  const [replyCompleted, setReplyCompleted] = useState(false);
  const handleAssistantTurnEnd = useCallback((id: string) => {
    if (navigation.currentId === id) setReplyCompleted(true);
    if (refreshOnAssistantTurnEnd) router.refresh();
  }, [navigation, refreshOnAssistantTurnEnd, router]);

  const handleMessagesChange = useCallback((id: string, next: ChatMessage[]) => {
    navigation.record(id, next);
  }, [navigation]);

  const handleRunningChange = useCallback((running: boolean, id: string, observer: string) => {
    const active = navigation.setRunning(id, observer, running);
    setRunningConversations((current) => {
      if (current.has(id) === active) return current;
      const next = new Set(current);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
    // An unmounted composer may finish its stream in the background. Its last
    // React snapshot is then partial; reopen from the durable transcript.
    if (!active && navigation.currentId !== id) navigation.invalidate(id);
  }, [navigation]);

  useEffect(() => {
    selectedConversationRef.current = selectedConversation;
  }, [selectedConversation]);

  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(modelStorageKey(recoveryPrincipal, workspaceMode, conversationId));
    } catch {
      stored = null;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedModelId(stored && modelOptions.some((option) => option.id === stored) ? stored : null);
  }, [conversationId, modelOptions, recoveryPrincipal, workspaceMode]);

  const selectedModel = modelOptions.find((option) => option.id === selectedModelId) ?? null;

  function chooseModel(id: string | null) {
    setSelectedModelId(id);
    try {
      if (id) window.localStorage.setItem(modelStorageKey(recoveryPrincipal, workspaceMode, conversationId), id);
      else window.localStorage.removeItem(modelStorageKey(recoveryPrincipal, workspaceMode, conversationId));
    } catch {
      // best-effort preference, same as drafts.
    }
  }

  const seenStorageKey = `${SEEN_KEY_PREFIX}${recoveryPrincipal}:${workspaceMode}`;

  const markSeen = useCallback(
    (conversationId: string, updatedAt: string) => {
      // Other tabs learn immediately over the channel; the storage event is
      // the slower fallback for browsers without BroadcastChannel.
      channelRef.current?.post({ at: updatedAt, conversationId, type: "seen" });
      setLastSeen((current) => {
        if (!isNewer(updatedAt, current[conversationId])) return current;
        const next = { ...current, [conversationId]: updatedAt };
        try {
          window.localStorage.setItem(seenStorageKey, JSON.stringify(next));
        } catch {
          // best-effort — a full/blocked store just means less cross-session memory.
        }
        return next;
      });
    },
    [seenStorageKey],
  );

  const handleDraftChange = useCallback((conversationId: string, hasDraft: boolean) => {
    setDraftIds((current) => {
      if (hasDraft === current.has(conversationId)) return current;
      const next = new Set(current);
      if (hasDraft) next.add(conversationId);
      else next.delete(conversationId);
      return next;
    });
  }, []);

  useEffect(() => {
    // Reads a browser-only preference after mount to avoid an SSR/client
    // hydration mismatch — same pattern as the theme toggle in app-shell.tsx.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRailCollapsed(window.localStorage.getItem(RAIL_COLLAPSED_KEY) === "true");
    const stored = Number(window.localStorage.getItem(RAIL_WIDTH_KEY));
    if (stored) {
      railWidthRef.current = clampRailWidth(stored);
      setRailWidth(railWidthRef.current);
    }
    setShortcutModifier(/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘⇧" : "Ctrl+Shift+");
  }, []);

  function toggleRailCollapsed() {
    setRailCollapsed((current) => {
      const next = !current;
      window.localStorage.setItem(RAIL_COLLAPSED_KEY, String(next));
      return next;
    });
  }

  // The rail is a working surface, not a fixed frame: conversation titles are
  // as long as the sentence someone opened with, so the width that stops them
  // being truncated is a per-person answer. Drag the divider, or take it with
  // the arrow keys — the separator is focusable so this is not mouse-only.
  const applyRailWidth = useCallback((width: number, persist = true) => {
    const next = clampRailWidth(width);
    railWidthRef.current = next;
    setRailWidth(next);
    // A drag emits a move event per frame; the preference is worth one write
    // when the pointer is released, not sixty on the way there.
    if (persist) window.localStorage.setItem(RAIL_WIDTH_KEY, String(next));
  }, []);

  function beginRailResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    // Stops the drag from turning into a text selection across the transcript.
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setRailResizing(true);
  }

  function trackRailResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!railResizing || !hubRef.current) return;
    applyRailWidth(event.clientX - hubRef.current.getBoundingClientRect().left, false);
  }

  function endRailResize(event: ReactPointerEvent<HTMLDivElement>) {
    if (!railResizing) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setRailResizing(false);
    window.localStorage.setItem(RAIL_WIDTH_KEY, String(railWidthRef.current));
  }

  function nudgeRailWidth(event: React.KeyboardEvent<HTMLDivElement>) {
    const delta = event.key === "ArrowLeft" ? -RAIL_WIDTH_STEP : event.key === "ArrowRight" ? RAIL_WIDTH_STEP : 0;
    if (delta) {
      event.preventDefault();
      applyRailWidth(railWidth + delta);
    } else if (event.key === "Home" || event.key === "Enter") {
      event.preventDefault();
      applyRailWidth(RAIL_WIDTH_DEFAULT);
    }
  }

  // Seed unread + draft state from localStorage after mount (SSR-safe). Any
  // conversation in the first snapshot with no stored seen-mark is treated as
  // already seen, so a fresh load never lights every row — only replies that
  // land afterward (poll) or arrived while a prior session was away flip unread.
  useEffect(() => {
    let seeded: Record<string, string> = {};
    try {
      seeded = { ...JSON.parse(window.localStorage.getItem(seenStorageKey) || "{}") };
    } catch {
      seeded = {};
    }
    for (const conversation of initialConversations) {
      if (!(conversation.conversationId in seeded)) seeded[conversation.conversationId] = conversation.updatedAt;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLastSeen(seeded);
    try {
      window.localStorage.setItem(seenStorageKey, JSON.stringify(seeded));
    } catch {
      // best-effort persistence.
    }

    const drafts = new Set<string>();
    const prefix = draftKeyFor(recoveryPrincipal, workspaceMode, "");
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key && key.startsWith(prefix) && (window.localStorage.getItem(key) || "").trim().length > 0) {
        drafts.add(key.slice(prefix.length));
      }
    }
    if (drafts.size > 0) {
      setDraftIds(drafts);
    }
    setHydrated(true);
    // Mount-only: the component remounts (key={workspaceMode}) per workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll for background replies (Slack threads, resumed turns) while the tab is
  // visible, including when another conversation is streaming. Poll
  // errors are swallowed — arrival is best-effort and must never flip the
  // runtime status banner, which is owned by /api/hermes/status.
  const pollEpoch = useRef(0);
  const pollConversations = useCallback(async () => {
    const epoch = pollEpoch.current;
    try {
      const response = await fetch(
        `/api/hermes/conversations?workspace=${workspaceMode}`
        + (agentId ? `&agent=${encodeURIComponent(agentId)}` : ""),
        { cache: "no-store" },
      );
      if (!response.ok) return;
      const body = (await response.json().catch(() => undefined)) as
        | { conversations?: RuntimeConversationSummary[] }
        | undefined;
      if (epoch !== pollEpoch.current || !body?.conversations) return;
      const incoming = conversationIdPrefix
        ? (body.conversations ?? []).filter((conversation) =>
            conversation.conversationId.startsWith(conversationIdPrefix))
        : body.conversations ?? [];
      setConversations((current) => mergeConversations(current, incoming));
    } catch {
      // silent — see comment above.
    }
  }, [agentId, conversationIdPrefix, workspaceMode]);
  useEffect(() => {
    // A changed workspace or agent filter invalidates any
    // in-flight poll response — the old effect's `cancelled` flag, as a ref.
    pollEpoch.current += 1;
  }, [pollConversations]);
  useAdaptivePoll(() => void pollConversations(), {
    activeMs: POLL_INTERVAL_MS,
    idleMs: POLL_INTERVAL_MS,
    active: false,
  });

  // Keep unread marks coherent across tabs — another tab stamping the shared
  // seen key means those conversations are no longer unread here either.
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key !== seenStorageKey || event.newValue === null) return;
      try {
        setLastSeen(JSON.parse(event.newValue));
      } catch {
        // ignore malformed cross-tab payloads.
      }
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [seenStorageKey]);

  useEffect(() => {
    if (!historyOpen) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setHistoryOpen(false);
    }
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [historyOpen]);

  // Latest state/handlers for the mount-only listeners below (cross-tab
  // channel, keyboard shortcuts) — refs instead of re-registering per render.
  const liveRef = useRef({
    historyOpen: false,
    searchQuery: "",
    startConversation: (() => {}) as (seed?: string) => void,
    toggleRail: () => {},
    workspaceMode,
  });
  useEffect(() => {
    liveRef.current = {
      historyOpen,
      searchQuery,
      startConversation,
      toggleRail: toggleRailCollapsed,
      workspaceMode,
    };
  });

  // Cross-tab coherence: another tab's sends update this sidebar, deletes
  // remove the row (and vacate it if it is open here), seen-marks clear
  // unread dots without waiting for the storage event.
  useEffect(() => {
    const channel = openChatChannel();
    channelRef.current = channel;
    if (!channel) return;
    const unsubscribe = channel.subscribe((event) => {
      if (event.type === "activity") {
        if (event.workspaceMode !== liveRef.current.workspaceMode) return;
        setConversations((current) => {
          const existing = current.find((item) => item.conversationId === event.conversationId);
          const summary: RuntimeConversationSummary = {
            conversationId: event.conversationId,
            messageCount: (existing?.messageCount ?? 0) + 1,
            source: existing?.source ?? "dashboard",
            title: existing?.title || event.title,
            updatedAt: event.updatedAt,
            ...(existing?.slackLink ? { slackLink: existing.slackLink } : {}),
            workspaceMode: event.workspaceMode,
          };
          return [summary, ...current.filter((item) => item.conversationId !== event.conversationId)];
        });
      } else if (event.type === "deleted") {
        navigation.invalidate(event.conversationId);
        setConversations((current) =>
          current.filter((item) => item.conversationId !== event.conversationId),
        );
        if (selectedConversationRef.current === event.conversationId) {
          liveRef.current.startConversation();
          toast("This conversation was deleted in another tab.");
        }
      } else if (event.type === "seen") {
        setLastSeen((current) =>
          isNewer(event.at, current[event.conversationId])
            ? { ...current, [event.conversationId]: event.at }
            : current,
        );
      }
    });
    return () => {
      unsubscribe();
      channel.close();
      channelRef.current = null;
    };
    // Navigation is stable for this workspace's mounted surface.
  }, [navigation]);

  // Chat-surface keyboard shortcuts. One handler, registered once; state is
  // read through liveRef. Bindings follow peer products (Cmd/Ctrl+Shift+O new
  // chat), never plain letters — this is a textarea-first surface.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      // Radix dialogs (share, publish) own the keyboard while open.
      if (document.querySelector('[role="dialog"]')) return;
      const live = liveRef.current;
      const mod = event.metaKey || event.ctrlKey;
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target
        && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable),
      );

      if (mod && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        live.startConversation();
        return;
      }
      if (mod && event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        live.toggleRail();
        return;
      }
      if (event.key === "Escape" && event.shiftKey) {
        event.preventDefault();
        composerApiRef.current?.focusInput();
        return;
      }
      if (event.key === "Escape" && !mod) {
        // Priority: the history drawer (its own effect closes it) → stop the
        // running reply → clear the rail search.
        if (live.historyOpen) return;
        if (composerApiRef.current?.stop()) return;
        if (live.searchQuery) {
          setSearchQuery("");
          searchInputRef.current?.blur();
        }
        return;
      }
      if (event.key === "/" && !mod && !event.altKey && !inEditable) {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  function startConversation(seed?: string) {
    setOpenProject(null);
    const nextId = conversationIdPrefix
      ? `${conversationIdPrefix}${crypto.randomUUID()}`
      : crypto.randomUUID();
    // Seeded starts ("Start a chat about it" under an empty search) write the
    // draft first so the composer hydrates it on mount.
    if (seed) seedDraft(recoveryPrincipal, workspaceMode, nextId, seed);
    navigation.select(nextId);
    selectedConversationRef.current = null;
    setIsLoadingHistory(false);
    setReplyCompleted(false);
    setConversationId(nextId);
    setMessages([]);
    setSelectedConversation(null);
    setHistoryError(null);
    setHistoryOpen(false);
    setSearchQuery("");
    replaceConversationUrl(null, workspaceMode);
  }

  // Warms the transcript cache the moment a row is hovered or focused, so the
  // click that follows opens instantly instead of paying the Hub→runtime
  // round-trip. In-flight ids are tracked so a hover can't stack duplicate
  // fetches; failures are silent — the click path still fetches for real.
  const prefetchingRef = useRef<Set<string>>(new Set());
  function prefetchConversation(conversationId: string) {
    if (navigation.peek(conversationId) !== undefined || prefetchingRef.current.has(conversationId)) return;
    prefetchingRef.current.add(conversationId);
    void fetchConversationMessages(conversationId)
      .catch(() => {})
      .finally(() => prefetchingRef.current.delete(conversationId));
  }

  function fetchConversationMessages(conversationId: string): Promise<ChatMessage[]> {
    return navigation.load(conversationId, async () => {
      const response = await fetch(
        `/api/hermes/conversations/${encodeURIComponent(conversationId)}?workspace=${workspaceMode}`
        + (agentId ? `&agent=${encodeURIComponent(agentId)}` : ""),
        { cache: "no-store" },
      );
      const body = (await response.json().catch(() => undefined)) as
        | { error?: string; messages?: ChatMessage[]; workspaceMode?: WorkspaceMode }
        | undefined;
      if (!response.ok || !body?.messages) {
        throw new Error(body?.error || "This conversation could not be loaded.");
      }
      if (body.workspaceMode !== workspaceMode) {
        throw new Error("This conversation belongs to a different workspace.");
      }
      return body.messages;
    });
  }

  async function openConversation(conversation: RuntimeConversationSummary) {
    const id = conversation.conversationId;
    if (id === navigation.currentId && id === selectedConversation && !openProject && !historyError) return;
    const selection = navigation.select(id);
    const cached = navigation.peek(id);
    selectedConversationRef.current = id;
    setOpenProject(null);
    setHistoryError(null);
    setReplyCompleted(false);
    setConversationId(id);
    setSelectedConversation(id);
    setMessages(cached ?? []);
    setIsLoadingHistory(!cached);
    setHistoryOpen(false);
    markSeen(id, conversation.updatedAt);
    replaceConversationUrl(id, workspaceMode);
    try {
      const fresh = await fetchConversationMessages(id);
      if (!navigation.isCurrent(selection)) return;
      setMessages(fresh);
    } catch (error) {
      if (!navigation.isCurrent(selection)) return;
      if (!cached) setHistoryError(error instanceof Error ? error.message : "Conversation history is unavailable.");
    } finally {
      if (navigation.isCurrent(selection)) setIsLoadingHistory(false);
    }
  }

  // A ?conversation= link should open that conversation, not a blank chat. Runs
  // once on mount against the server-rendered list; an id no longer in the list
  // (deleted, or from another workspace) simply falls through to a new chat.
  // Sits below openConversation because the compiler lint requires the
  // declaration to precede this reference.
  useEffect(() => {
    if (!initialSelectedConversationId) return;
    const target = initialConversations.find(
      (item) => item.conversationId === initialSelectedConversationId,
    );
    // Mount-only URL restore; the synchronous state writes are the point, same as a click.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (target) void openConversation(target);
    // Mount-only: this decides the surface's initial conversation from the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleConversationActivity(input: {
    conversationId: string;
    title: string;
    workspaceMode: WorkspaceMode;
  }) {
    const now = new Date().toISOString();
    channelRef.current?.post({
      conversationId: input.conversationId,
      title: input.title.slice(0, 72),
      type: "activity",
      updatedAt: now,
      workspaceMode: input.workspaceMode,
    });
    if (navigation.currentId === input.conversationId) {
      selectedConversationRef.current = input.conversationId;
      setSelectedConversation(input.conversationId);
      replaceConversationUrl(input.conversationId, input.workspaceMode);
      markSeen(input.conversationId, now);
    }
    setConversations((current) => {
      const existing = current.find((item) => item.conversationId === input.conversationId);
      const summary: RuntimeConversationSummary = {
        conversationId: input.conversationId,
        messageCount: (existing?.messageCount ?? 0) + 1,
        source: existing?.source ?? "dashboard",
        title: existing?.title || input.title.slice(0, 72),
        updatedAt: now,
        workspaceMode: input.workspaceMode,
      };
      return [summary, ...current.filter((item) => item.conversationId !== input.conversationId)];
    });
  }

  async function deleteConversation(conversation: RuntimeConversationSummary) {
    if (runningConversations.has(conversation.conversationId)) {
      toast("Stop this conversation’s reply before deleting it.");
      return;
    }
    if (!window.confirm(`Delete "${conversation.title}"? This removes it from your runtime.`)) return;
    try {
      const response = await fetch(
        `/api/hermes/conversations/${encodeURIComponent(conversation.conversationId)}?workspace=${workspaceMode}`
        + (agentId ? `&agent=${encodeURIComponent(agentId)}` : ""),
        { method: "DELETE" },
      );
      const body = (await response.json().catch(() => undefined)) as
        | { error?: string; sharedCopyRemains?: boolean }
        | undefined;
      if (!response.ok) throw new Error(body?.error || "This conversation could not be deleted.");
      const uiStorage = chatUiBrowserStorage();
      if (uiStorage) {
        clearChatUiConversation(uiStorage, {
          agentId,
          conversationId: conversation.conversationId,
          recoveryPrincipal,
          workspaceMode,
        });
      }
      channelRef.current?.post({ conversationId: conversation.conversationId, type: "deleted" });
      setConversations((current) =>
        current.filter((item) => item.conversationId !== conversation.conversationId),
      );
      navigation.invalidate(conversation.conversationId);
      if (navigation.currentId === conversation.conversationId) startConversation();
      // Deleting your copy is not the same as un-sharing. Say so rather than
      // letting someone assume the recipients lost it too.
      toast.success(
        body?.sharedCopyRemains
          ? "Deleted. The copy you shared is still available to its recipients."
          : "Conversation deleted.",
      );
    } catch (deleteError) {
      toast.error(
        deleteError instanceof Error ? deleteError.message : "This conversation could not be deleted.",
      );
    }
  }

  // Owner-download only: the transcript is fetched fresh from the runtime (the
  // canonical copy — the Hub stores no messages) and rendered to Markdown
  // entirely client-side. Nothing is shared.
  async function exportConversation(conversation: RuntimeConversationSummary) {
    try {
      const exportMessages = await fetchConversationMessages(conversation.conversationId);
      const markdown = conversationToMarkdown({
        assistantLabel: "Saad",
        exportedAt: new Date(),
        messages: exportMessages,
        title: conversation.title,
        workspaceLabel: workspaceMode === "company" ? "Company" : "Private",
      });
      downloadTextFile(exportFileName(conversation.title, new Date()), markdown);
      toast.success("Exported. Downloads to your device — nothing is shared.");
    } catch (exportError) {
      toast.error(
        exportError instanceof Error ? exportError.message : "This conversation could not be exported.",
      );
    }
  }

  const groupedConversations = groupConversations(conversations);

  // ---- Rail search + source filter (client-side over the loaded list) ----
  const trimmedQuery = searchQuery.trim().toLowerCase();
  const searchActive = trimmedQuery.length > 0;
  // Office conversations count as "dashboard" here: they are chats with Saad,
  // not agent-page threads, so they must not summon (or dodge) the Agents chip.
  const distinctSources = new Set(
    conversations.map((conversation) =>
      conversation.source === "slack"
        ? "slack"
        : conversation.source === "dashboard" || conversation.source === "office"
          ? "dashboard"
          : "agent",
    ),
  );
  const showSourceChips = distinctSources.size > 1;
  const sourceFiltered = sourceFilter === "all"
    ? conversations
    : conversations.filter((conversation) =>
        sourceFilter === "slack"
          ? conversation.source === "slack"
          : conversation.source === "agent" || conversation.source === "agent-setup",
      );
  const matchedConversations = searchActive
    ? sourceFiltered.filter((conversation) => conversation.title.toLowerCase().includes(trimmedQuery))
    : sourceFiltered;
  // Shared-with-you projects join search results by title; the source chips
  // don't apply to them (they aren't runtime conversations).
  const matchedProjects = searchActive && sourceFilter === "all"
    ? deliveredProjects.filter((project) => project.title.toLowerCase().includes(trimmedQuery))
    : [];
  const matchCount = matchedConversations.length + matchedProjects.length;

  // One row renderer for both the grouped list and flat search results, so
  // unread dots, drafts, origin badges, and row actions behave identically.
  function renderConversationRow(conversation: RuntimeConversationSummary): ReactNode {
    const hasDraft = draftIds.has(conversation.conversationId);
    const isSelected = conversation.conversationId === selectedConversation && !openProject;
    // `hydrated` gates unread until the mount seed effect runs; without it
    // lastSeen is {} on the first paint and every row would flash unread.
    const isUnread = hydrated && !isSelected
      && isNewer(conversation.updatedAt, lastSeen[conversation.conversationId]);
    return (
      <div className="conversation-row" key={conversation.conversationId}>
        <button
          aria-label={isUnread ? `${conversation.title}, unread` : undefined}
          className="conversation-item"
          data-active={isSelected}
          data-unread={isUnread}
          aria-current={isSelected ? "page" : undefined}
          onClick={() => openConversation(conversation)}
          onFocus={() => prefetchConversation(conversation.conversationId)}
          onPointerEnter={() => prefetchConversation(conversation.conversationId)}
          type="button"
        >
          {isUnread ? <span aria-hidden="true" className="conversation-unread-dot" /> : null}
          {conversation.source === "slack" ? (
            // Same Saad, same memory — but knowing a thread came from
            // Slack is the difference between "where did this go" and
            // "that's the one I started on my phone". It leads the row.
            <span className="conversation-origin" title="Started in Slack">
              <SlackLogo size={11} />
            </span>
          ) : conversation.source === "telegram" ? (
            <span className="conversation-origin" title="Started in Telegram">
              <TelegramLogo size={11} />
            </span>
          ) : conversation.source === "agent" ? (
            <span className="conversation-origin" title="Conversation with an agent">
              <Bot aria-hidden="true" size={11} />
            </span>
          ) : conversation.source === "agent-setup" ? (
            <span className="conversation-origin" title="Agent setup conversation">
              <Bot aria-hidden="true" size={11} />
            </span>
          ) : conversation.source === "office" ? (
            <span className="conversation-origin" title="Started in the Office">
              <Building2 aria-hidden="true" size={11} />
            </span>
          ) : null}
          <strong>{conversation.title}</strong>
          {runningConversations.has(conversation.conversationId) ? (
            <span className="conversation-draft" title="Reply continues while you browse other chats"><LoaderCircle aria-hidden="true" className="spin" size={11} /> Working</span>
          ) : hasDraft ? (
            <span className="conversation-draft">Draft</span>
          ) : (
            <RelativeTime iso={conversation.updatedAt} />
          )}
        </button>
        <ConversationActions title={conversation.title} running={runningConversations.has(conversation.conversationId)} onExport={() => void exportConversation(conversation)} onShare={() => setShareTarget(conversation)} onDelete={() => void deleteConversation(conversation)} />
      </div>
    );
  }

  function renderProjectRow(project: SharedProjectSummary): ReactNode {
    return (
      <button
        className="conversation-item conversation-item-shared"
        data-active={openProject?.id === project.id}
        key={project.id}
        onClick={() => {
          navigation.select(`shared:${project.id}`);
          selectedConversationRef.current = null;
          setIsLoadingHistory(false);
          setHistoryError(null);
          setOpenProject(project);
          setHistoryOpen(false);
        }}
        type="button"
      >
        <strong>{project.title}</strong>
        <small>
          <Users aria-hidden="true" size={11} />
          {project.ownerLabel} · {project.messageCount} messages
        </small>
      </button>
    );
  }

  return (
    <div
      className={`chat-hub ${styles.chat}`}
      data-rail-collapsed={railCollapsed}
      data-rail-resizing={railResizing}
      ref={hubRef}
      style={{ "--rail-width": `${railWidth}px` } as CSSProperties}
    >
      <button
        aria-label="Dismiss conversation history"
        className="chat-history-backdrop"
        data-open={historyOpen}
        onClick={() => setHistoryOpen(false)}
        type="button"
      />
      <aside className="conversation-rail" aria-label="Conversation history" data-open={historyOpen} id="conversation-history">
        <div className="conversation-rail-head">
          <div className="conversation-rail-title">
            {backHref ? (
              <Link
                aria-label="Back to agents"
                className="icon-button conversation-back"
                href={backHref}
                title="Back to agents"
              >
                <ArrowLeft aria-hidden="true" size={16} />
              </Link>
            ) : null}
            <strong>Chats</strong>
          </div>
          <div className="conversation-rail-actions">
            <button aria-label="Close conversation history" className="icon-button conversation-close" onClick={() => setHistoryOpen(false)} type="button">
              <X aria-hidden="true" size={17} />
            </button>
          </div>
        </div>

        <button
          className="new-conversation-button"
          onClick={() => startConversation()}
          title={shortcutModifier ? `New Chat ${shortcutModifier}O` : undefined}
          type="button"
        >
          <Plus aria-hidden="true" size={17} />
          New Chat
        </button>

        <div className="conversation-search">
          <Search aria-hidden="true" size={14} />
          <input
            aria-label="Search chats"
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setSearchQuery("");
                event.currentTarget.blur();
              }
            }}
            placeholder="Search chats"
            ref={searchInputRef}
            type="search"
            value={searchQuery}
          />
          {searchActive ? (
            <button
              aria-label="Clear search"
              className="conversation-search-clear"
              onClick={() => {
                setSearchQuery("");
                searchInputRef.current?.focus();
              }}
              type="button"
            >
              <X aria-hidden="true" size={13} />
            </button>
          ) : null}
        </div>

        {showSourceChips ? (
          <div aria-label="Filter conversations by source" className="conversation-filter-chips" role="group">
            <button
              className="conversation-filter-chip"
              data-active={sourceFilter === "all"}
              onClick={() => setSourceFilter("all")}
              type="button"
            >
              All
            </button>
            {distinctSources.has("slack") ? (
              <button
                className="conversation-filter-chip"
                data-active={sourceFilter === "slack"}
                onClick={() => setSourceFilter(sourceFilter === "slack" ? "all" : "slack")}
                type="button"
              >
                <SlackLogo size={11} /> Slack
              </button>
            ) : null}
            {distinctSources.has("agent") ? (
              <button
                className="conversation-filter-chip"
                data-active={sourceFilter === "agent"}
                onClick={() => setSourceFilter(sourceFilter === "agent" ? "all" : "agent")}
                type="button"
              >
                <Bot aria-hidden="true" size={11} /> Agents
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="conversation-list">
          {searchActive || sourceFilter !== "all" ? (
            matchCount > 0 ? (
              <div className="conversation-group">
                <div className="conversation-search-count" role="status">
                  {matchCount} {matchCount === 1 ? "match" : "matches"}
                </div>
                {matchedConversations.map(renderConversationRow)}
                {matchedProjects.map(renderProjectRow)}
              </div>
            ) : (
              <div className="conversation-empty conversation-search-empty">
                {searchActive ? (
                  <>
                    <span>No conversations match &ldquo;{searchQuery.trim()}&rdquo;</span>
                    <button
                      className="soft-button"
                                onClick={() => startConversation(searchQuery.trim())}
                      type="button"
                    >
                      Start a chat about it
                    </button>
                  </>
                ) : (
                  <span>No conversations from this source yet.</span>
                )}
              </div>
            )
          ) : (
            <>
              {conversations.length > 0 ? (
                GROUP_ORDER.map((group) => {
                  const items = groupedConversations.get(group);
                  if (!items || items.length === 0) return null;
                  return (
                    <div className="conversation-group" key={group}>
                      <div className="conversation-group-label">{group}</div>
                      {items.map(renderConversationRow)}
                    </div>
                  );
                })
              ) : deliveredProjects.length === 0 ? (
                <div className="conversation-empty">
                  <SaadMascot size="mini" state="resting" />
                  <span>
                    {workspaceMode === "company"
                      ? "Quiet in here. Team questions you ask will appear here."
                      : "Quiet in here. Ask anything — your first conversation will appear here."}
                  </span>
                </div>
              ) : null}

              {deliveredProjects.length > 0 ? (
                <div className="conversation-group" key="shared">
                  <div className="conversation-group-label">Shared with you</div>
                  {deliveredProjects.map(renderProjectRow)}
                </div>
              ) : null}
            </>
          )}
        </div>
        {/* "Saad suggests teaching the company": agent-drafted learning
            proposals, owner-only, personal workspace only. Self-fetching and
            renders nothing while empty. */}
        {workspaceMode === "personal" && !agentId ? <LearningProposalsCard /> : null}
        {historyError ? <p className="conversation-error" role="alert">{historyError}</p> : null}
        <nav aria-label="More workspace destinations" className="conversation-mobile-nav">
          <Link href="/agents"><Network aria-hidden="true" size={18} />Agents</Link>
          <Link href={workspaceMode === "personal" ? "/office?workspace=personal" : "/office"}><Building2 aria-hidden="true" size={18} />Office</Link>
          <Link href="/settings"><Settings2 aria-hidden="true" size={18} />Settings</Link>
        </nav>
      </aside>

      <div
        aria-label="Resize conversation list"
        aria-orientation="vertical"
        aria-valuemax={RAIL_WIDTH_MAX}
        aria-valuemin={RAIL_WIDTH_MIN}
        aria-valuenow={railWidth}
        className="rail-resizer"
        onDoubleClick={() => applyRailWidth(RAIL_WIDTH_DEFAULT)}
        onKeyDown={nudgeRailWidth}
        onPointerCancel={endRailResize}
        onPointerDown={beginRailResize}
        onPointerMove={trackRailResize}
        onPointerUp={endRailResize}
        role="separator"
        tabIndex={railCollapsed ? -1 : 0}
        title="Drag to resize · double-click to reset"
      />

      <section className="chat-workspace" aria-label="Saad conversation">
        <div className="chat-workspace-head">
          <div className="workspace-identity">
            <button
              aria-controls="conversation-history"
              aria-expanded={historyOpen}
              aria-label="Open conversation history"
              className="icon-button conversation-trigger"
              onClick={() => setHistoryOpen(true)}
              type="button"
            >
              <PanelLeft aria-hidden="true" size={17} />
            </button>
            <button
              aria-label={railCollapsed ? "Show conversation history" : "Hide conversation history"}
              aria-pressed={!railCollapsed}
              className="icon-button rail-collapse-toggle"
              onClick={toggleRailCollapsed}
              title={shortcutModifier ? `${railCollapsed ? "Show" : "Hide"} sidebar ${shortcutModifier}S` : undefined}
              type="button"
            >
              {railCollapsed ? <PanelLeft aria-hidden="true" size={17} /> : <ChevronLeft aria-hidden="true" size={17} />}
            </button>
            <WorkspacePageHeader compact className={styles.chatIdentity} eyebrow={<>{surfaceLabel} · {workspaceMode === "company" ? "Company workspace" : "Only you"}</>} title={openProject?.title ?? conversations.find((item) => item.conversationId === selectedConversation)?.title ?? "New conversation"} />
            {(() => {
              const active = conversations.find(
                (conversation) => conversation.conversationId === selectedConversation,
              );
              return active?.slackLink ? (
                <a
                  className="soft-button"
                  href={active.slackLink}
                  rel="noreferrer"
                  target="_blank"
                  title="This conversation started in Slack — open the original thread"
                >
                  <SlackLogo size={12} /> Open in Slack
                </a>
              ) : active?.source === "office" && active.sourceAgentId ? (
                <Link
                  className="soft-button"
                  href={officeChatHref(active.sourceAgentId, workspaceMode)}
                  title="This conversation started in the Office — continue it beside the desk"
                >
                  <Building2 aria-hidden="true" size={12} /> Open in Office
                </Link>
              ) : null;
            })()}
          </div>
          <ChatModelSwitcher
            onSelect={chooseModel}
            options={modelOptions}
            selectedId={selectedModelId}
          />
          {runningConversations.size > 0 ? <span className={styles.backgroundWork} title="Replies continue while you switch conversations"><LoaderCircle aria-hidden="true" className="spin" size={12} /> {runningConversations.size} running</span> : null}
          {headerActions}
        </div>

        {openProject ? (
          <SharedProjectView key={openProject.id} project={openProject} />
        ) : isLoadingHistory ? (
          <ChatHistorySkeleton />
        ) : historyError ? (
          <div className="chat-empty-state" role="status">
            <p>This conversation could not be loaded.</p>
            <button className="soft-button" onClick={() => {
              const target = conversations.find((item) => item.conversationId === conversationId);
              if (target) void openConversation(target);
            }} type="button">Try again</button>
          </div>
        ) : (
          <HermesComposer
            agentId={agentId}
            browserAgentId={browserAgentId}
            autoFocusInput
            composerApiRef={composerApiRef}
            conversationId={conversationId}
            conversationTitle={conversationTitle}
            emptyTitle={workspaceMode === "company" ? "What can Stack help with?" : undefined}
            firstName={firstName}
            initialPrompt={initialPrompt}
            initialMessages={messages}
            key={conversationId}
            onAssistantTurnEnd={handleAssistantTurnEnd}
            onConversationActivity={handleConversationActivity}
            onDraftChange={handleDraftChange}
            onMessagesChange={handleMessagesChange}
            onRunningChange={handleRunningChange}
            recoveryPrincipal={recoveryPrincipal}
            selectedModel={selectedModel}
            // Reopening a conversation whose last message is the person's own
            // (a turn still running when they navigated away, or a slow one)
            // resumes it: the composer shows "still working" and polls for the
            // answer instead of leaving an empty bubble. The agent surfaces
            // already do this; My Saad is where long turns most often get left.
            resumeIncompleteTurn
            // The company runtime reads Intercom, GitHub, Notion and the Stack
            // replica — it has no email or calendar, so the personal-flavoured
            // defaults ("Summarize my unread email") would promise access it
            // structurally lacks.
            suggestions={suggestions ?? (workspaceMode === "company" ? COMPANY_SUGGESTIONS : undefined)}
            workspaceMode={workspaceMode}
          />
        )}
        {/* Delight beat 2: one-time celebration under the first completed
            My Saad reply (localStorage-keyed inside the component). */}
        {workspaceMode === "personal"
          && !agentId
          && !openProject
          && (replyCompleted || messages.some((message) => message.role === "assistant")) ? (
          <FirstReplyCard
            storageKey="hermes-first-reply-celebrated"
            title="That's your Saad."
            body="It remembers this conversation, and only you can read it."
          />
        ) : null}
      </section>

      {shareTarget ? (
        <ConversationShareDialog
          conversationId={shareTarget.conversationId}
          onOpenChange={(next) => { if (!next) setShareTarget(null); }}
          open
          title={shareTarget.title}
          workspaceMode={workspaceMode}
        />
      ) : null}
    </div>
  );
}
