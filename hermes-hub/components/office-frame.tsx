"use client";

import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Expand, LayoutDashboard, LoaderCircle, MessageSquare, RotateCcw, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { OfficeChatPane } from "@/components/office-chat-pane";
import { SegmentedTabs } from "@/components/ui";
import styles from "./workspace-experience.module.css";
import {
  OFFICE_ACTIVITY_PREVIEW_MAX,
  OFFICE_ACTIVITY_TOOL_MAX,
  parseOfficeToHubMessage,
  type HubToOfficeMessage,
} from "@/lib/office-bridge";
import { isOfficeAgentId, OFFICE_MAIN_AGENT_ID } from "@/lib/office-chat-target";

/**
 * Client wrapper around the office iframe: forwards `?focus=<agentId>`,
 * `?focus=<agentId>&edit=brain` (the agent's brain editor instead of just its
 * desk), `?board=1`, and `?chat=<agentId>` (the chat pane on that desk's
 * conversation, camera on the desk) deep links into the office via the typed
 * postMessage bridge, and turns office-originated messages into either a
 * chat-pane open (hub:open-chat → the pane beside the frame, same page) or a
 * router push (hub:open-task → /tasks?task=…, hub:open-conversation →
 * /home?conversation=…, hub:open-agents → /agents or a validated subpath).
 * Messages are only accepted from this exact frame on our own origin.
 *
 * The hub hosts the chat: on load the frame tells the office so
 * (office:chat-host), and the office hands every chat click over instead of
 * opening its own dock. Turn activity flows back the other way
 * (office:agent-activity) so the desk animates while the hub-side turn runs.
 *
 * `workspaceMode` is the mode the embedded office's token was minted for: a
 * conversation born in the personal office lives in the personal chat list, so
 * its open-conversation push must land on My Saad, not Ask Stack.
 */
export function OfficeFrame({
  firstName,
  recoveryPrincipal,
  src,
  workspaceMode = "company",
}: {
  firstName?: string;
  recoveryPrincipal: string;
  src: string;
  workspaceMode?: "company" | "personal";
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const loadedRef = useRef(false);
  const [reload, setReload] = useState(0);
  const [loadedKey, setLoadedKey] = useState("");
  const [slowKey, setSlowKey] = useState("");
  const [notice, setNotice] = useState("");
  const frameKey = `${src}:${reload}`;
  const loading = loadedKey !== frameKey;
  useEffect(() => {
    if (!loading) return;
    const timer = window.setTimeout(() => setSlowKey(frameKey), 15_000);
    return () => window.clearTimeout(timer);
  }, [frameKey, loading]);

  const chatParam = searchParams.get("chat");
  const chatDeepLink = isOfficeAgentId(chatParam) ? chatParam : null;
  // `?chat=` also walks the camera over; a plain `?focus=` leaves the pane alone.
  const focusAgentId = searchParams.get("focus") ?? chatDeepLink;
  const editBrain = searchParams.get("edit") === "brain";
  const openBoard = searchParams.get("board") === "1";

  // The chat pane: which desk it is on, or null when closed. Opened by the
  // office (a desk click, its CHAT button), the toolbar button, or ?chat=.
  const [chatAgentId, setChatAgentId] = useState<string | null>(chatDeepLink);
  // A new ?chat= while the page is up (an "Chat at desk" link clicked from the
  // shell) re-targets the pane; closing it by hand afterwards must stick, so
  // the deep link is adopted once per change, during render, not re-applied.
  const [adoptedDeepLink, setAdoptedDeepLink] = useState(chatDeepLink);
  if (chatDeepLink !== adoptedDeepLink) {
    setAdoptedDeepLink(chatDeepLink);
    if (chatDeepLink) setChatAgentId(chatDeepLink);
  }

  const postToOffice = useCallback((message: HubToOfficeMessage) => {
    const target = frameRef.current?.contentWindow;
    if (!target) return;
    target.postMessage(message, window.location.origin);
  }, []);

  const postDeepLinks = useCallback(() => {
    const target = frameRef.current?.contentWindow;
    if (!target) return;
    const origin = window.location.origin;
    // Announced first so the office never opens its own dock for a click that
    // lands between frame load and the deep links below.
    target.postMessage({ v: 1, type: "office:chat-host" } satisfies HubToOfficeMessage, origin);
    if (focusAgentId) {
      // `&edit=brain` upgrades the focus link: the office opens the agent's
      // brain editor (which itself focuses the desk) instead of just walking
      // the camera over.
      const message: HubToOfficeMessage = editBrain
        ? { v: 1, type: "office:edit-agent", agentId: focusAgentId }
        : { v: 1, type: "office:focus-agent", agentId: focusAgentId };
      target.postMessage(message, origin);
    }
    if (openBoard) {
      const message: HubToOfficeMessage = { v: 1, type: "office:open-board" };
      target.postMessage(message, origin);
    }
  }, [editBrain, focusAgentId, openBoard]);

  // Params changed while the office is already running (an "Open in Office"
  // link clicked from elsewhere in the hub shell): forward the new deep link
  // without reloading the frame. The initial send rides the load event below.
  useEffect(() => {
    if (loadedRef.current) postDeepLinks();
  }, [postDeepLinks]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const message = parseOfficeToHubMessage(event, window.location.origin);
      if (!message) return;
      if (message.type === "hub:open-chat") {
        const agentId = message.agentId ?? OFFICE_MAIN_AGENT_ID;
        // The office's own ids are already desk-shaped; anything else is a
        // roster entry the pane cannot route, so it falls back to the main desk.
        setChatAgentId(isOfficeAgentId(agentId) ? agentId : OFFICE_MAIN_AGENT_ID);
      } else if (message.type === "hub:open-task") {
        router.push(`/tasks?task=${encodeURIComponent(message.taskId)}`);
      } else if (message.type === "hub:open-agents") {
        // The bridge guard restricts path to the /agents routes.
        router.push(message.path ?? "/agents");
      } else if (message.type === "hub:open-path") {
        // The bridge guard restricts path to the allowlisted hub routes.
        router.push(message.path);
      } else {
        const workspace = workspaceMode === "personal" ? "&workspace=personal" : "";
        router.push(`/home?conversation=${encodeURIComponent(message.conversationId)}${workspace}`);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [router, workspaceMode]);

  // A hub-side turn on a desk: the office animates the agent (bridge) and the
  // Agents tab shows it working (presence), the way the office's own dock did.
  const handleChatActivity = useCallback((agentId: string, running: boolean) => {
    postToOffice({ v: 1, type: "office:agent-activity", agentId, state: running ? "working" : "idle" });
    void fetch("/api/office/presence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: workspaceMode, agentId, status: running ? "working" : "idle" }),
      keepalive: !running,
    }).catch(() => {
      /* presence is decoration; the chat does not depend on it */
    });
  }, [postToOffice, workspaceMode]);

  // Tool and reply telemetry from the hub-side turn, mirrored onto the desk:
  // the office's own dock used to see these on its socket; the pane hands
  // them over as short labels so the desk monitor and speech bubble stay
  // alive now that the hub hosts the chat.
  const handleChatTool = useCallback((agentId: string, tool: string | null) => {
    if (!tool) return;
    postToOffice({
      v: 1, type: "office:agent-activity", agentId, state: "working",
      tool: tool.replace(/[\r\n]+/g, " ").slice(0, OFFICE_ACTIVITY_TOOL_MAX),
    });
  }, [postToOffice]);
  const handleChatReply = useCallback((agentId: string, text: string) => {
    const preview = text.replace(/\s+/g, " ").trim().slice(0, OFFICE_ACTIVITY_PREVIEW_MAX);
    postToOffice({ v: 1, type: "office:agent-activity", agentId, state: "replied", ...(preview ? { preview } : {}) });
  }, [postToOffice]);

  const chatOpen = chatAgentId !== null;

  return (
    <div className={styles.office} data-chat-open={chatOpen}>
      <WorkspacePageHeader compact className={styles.officeToolbar} eyebrow={workspaceMode === "personal" ? "Personal workspace" : "Company workspace"} title="Office" description={workspaceMode === "personal" ? "Your agents, in one room" : "Your team, at a glance"} actions={<div className={styles.officeActions}>
          <button
            aria-pressed={chatOpen}
            className="soft-button"
            data-active={chatOpen}
            disabled={loading && !chatOpen}
            type="button"
            onClick={() => setChatAgentId((current) => (current ? null : OFFICE_MAIN_AGENT_ID))}
          ><MessageSquare size={14} /> Chat</button>
          <button className="soft-button" disabled={loading} type="button" onClick={() => postToOffice({ v: 1, type: "office:open-board" })}><LayoutDashboard size={14} /> Task board</button>
          <Link className="soft-button" href={workspaceMode === "personal" ? "/agents?scope=yours" : "/agents?scope=company"}><Users size={14} /> Agents</Link>
          <button aria-label="Reload office" className="icon-button" type="button" onClick={() => { loadedRef.current = false; setReload((value) => value + 1); setNotice(""); router.refresh(); }}><RotateCcw size={15} /></button>
          <button aria-label="Expand office" className="icon-button" type="button" onClick={async () => { try { const frame = frameRef.current; if (!frame?.requestFullscreen) throw new Error("Unavailable"); await frame.requestFullscreen(); } catch { setNotice("Full screen is unavailable in this browser."); } }}><Expand size={15} /></button>
        </div>} />
      <SegmentedTabs
        className={`workspace-tabs ${styles.officeTabs}`}
        label="Office workspace"
        value={workspaceMode}
        items={[
          { id: "company", label: "Company", href: "/office?workspace=company" },
          { id: "personal", label: "Personal", href: "/office?workspace=personal" },
        ]}
      />
      {notice ? <p className={styles.officeNotice} role="status">{notice}</p> : null}
      <div className={styles.officeCanvas} data-chat-open={chatOpen}>
        <div className={styles.officeStage}>
          {loading ? <div className={styles.officeLoading} role="status"><LoaderCircle size={22} className="spin" /><strong>{slowKey === frameKey ? "The office is taking longer to open" : "Opening your office"}</strong><span>{slowKey === frameKey ? "You can reload above or continue in Agents and Tasks." : "Connecting to your workspace…"}</span></div> : null}
          <iframe
            allow="fullscreen"
            className="office-embed-frame"
            key={frameKey}
            onLoad={() => {
              loadedRef.current = true;
              setLoadedKey(frameKey);
              postDeepLinks();
            }}
            ref={frameRef}
            src={src}
            title="3D office"
          />
        </div>
        {chatAgentId ? (
          <OfficeChatPane
            agentId={chatAgentId}
            firstName={firstName}
            key={`${workspaceMode}:${chatAgentId}`}
            onActivity={handleChatActivity}
            onClose={() => setChatAgentId(null)}
            onReply={handleChatReply}
            onTool={handleChatTool}
            recoveryPrincipal={recoveryPrincipal}
            workspaceMode={workspaceMode}
          />
        ) : null}
      </div>
    </div>
  );
}
