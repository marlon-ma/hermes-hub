"use client";

import { LoaderCircle, Plus, Square, Users, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { EmptyState, Note, Panel, Pill, SectionHeader, TextAreaField, TextField, Tile, TileList } from "@/components/ui";
import type { RoomEvent, RoomMemberOption, RoomSummary, RoomWorkspace } from "@/lib/hermes/agent-rooms";

type RoomView = { room: RoomSummary; events: RoomEvent[]; cursor: number; latestSeq: number; hasMore: boolean };
type RoomAction = "send" | "stop" | "disband";

const POLL_MS = 4_000;

function eventText(event: RoomEvent): string {
  for (const key of ["text", "content", "message", "summary", "reason", "name"]) {
    const value = event.payload[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function eventSpeaker(event: RoomEvent, room: RoomSummary): string {
  const memberId = typeof event.payload.member_id === "string" ? event.payload.member_id : null;
  const member = memberId ? room.members.find((entry) => entry.memberId === memberId) : null;
  if (member) return member.displayName;
  if (event.actor.kind === "user") return "You";
  if (event.actor.kind === "gateway") return "Room";
  return event.actor.id ?? event.actor.kind ?? "Room";
}

function kindLabel(kind: string): string {
  switch (kind) {
    case "message.user": return "";
    case "turn.started": return "started a turn";
    case "turn.settled": return "";
    case "turn.failed": return "turn failed";
    case "turn.cancelled": return "turn cancelled";
    case "turn.deferred": return "deferred";
    case "room.created": return "room opened";
    case "room.disbanded": return "room closed";
    case "room.stop_requested": return "stop requested";
    case "room.members_changed": return "members changed";
    case "member.unavailable": return "member unavailable";
    default: return kind.replace(/[._]/g, " ");
  }
}

function statusTone(status: string): "positive" | "neutral" {
  return status === "active" ? "positive" : "neutral";
}

export function AgentRooms({
  initialMembers,
  initialRooms,
  workspace,
}: {
  initialMembers: RoomMemberOption[];
  initialRooms: RoomSummary[];
  workspace: RoomWorkspace;
}) {
  const [rooms, setRooms] = useState(initialRooms);
  const [members] = useState(initialMembers);
  const [selected, setSelected] = useState<string | null>(initialRooms[0]?.roomId ?? null);
  const [view, setView] = useState<RoomView | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, RoomAction>>({});
  const [createPending, setCreatePending] = useState(false);
  const [readState, setReadState] = useState<{ roomId: string; error: string | null; loading: boolean } | null>(null);
  const mutationLocks = useRef(new Set<string>());
  const refreshRef = useRef<(() => void) | null>(null);
  const followLog = useRef(true);
  const logRef = useRef<HTMLOListElement>(null);
  const query = `workspace=${encodeURIComponent(workspace)}`;
  const draft = selected ? drafts[selected] ?? "" : "";
  const busy = selected ? pending[selected] ?? null : null;
  const readError = readState?.roomId === selected ? readState.error : null;
  const refreshing = readState?.roomId === selected && readState.loading;

  const load = useCallback(async (roomId: string, since: number, signal: AbortSignal) => {
    const response = await fetch(`/api/agents/rooms/${encodeURIComponent(roomId)}?${query}&since=${since}`, { cache: "no-store", signal });
    const body = await response.json().catch(() => null) as (RoomView & { error?: string }) | null;
    if (!response.ok || !body?.room) throw new Error(body?.error || "The room could not be loaded.");
    return body;
  }, [query]);

  // Select → full load; then a light poll for the log delta while the tab is visible.
  useEffect(() => {
    if (!selected) return;
    let disposed = false;
    let inFlight = false;
    let cursor = 0;
    let hasLoaded = false;
    const controller = new AbortController();
    followLog.current = true;
    const tick = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      setReadState((current) => ({ roomId: selected, error: current?.roomId === selected ? current.error : null, loading: true }));
      try {
        const next = await load(selected, cursor, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
        if (disposed) return;
        const previousCursor = cursor;
        const replace = !hasLoaded;
        cursor = Math.max(cursor, next.cursor);
        hasLoaded = true;
        setView((current) => {
          const merged = replace || !current || current.room.roomId !== next.room.roomId
            ? next.events
            : [...current.events, ...next.events.filter((event) => event.seq > previousCursor)];
          return { ...next, events: merged };
        });
        setRooms((current) => current.map((room) => (room.roomId === next.room.roomId ? next.room : room)));
        setReadState({ roomId: selected, error: null, loading: false });
      } catch (error) {
        if (!disposed) setReadState({ roomId: selected, error: error instanceof Error ? error.message : "The room could not be loaded.", loading: false });
      } finally {
        inFlight = false;
      }
    };
    refreshRef.current = () => { void tick(); };
    const kickoff = window.setTimeout(() => void tick(), 0);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void tick(); }, POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      controller.abort();
      refreshRef.current = null;
      window.clearTimeout(kickoff);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [selected, load]);

  useEffect(() => {
    const node = logRef.current;
    if (node && followLog.current) node.scrollTop = node.scrollHeight;
  }, [view?.room.roomId, view?.events.length]);

  async function create() {
    if (mutationLocks.current.has("create")) return;
    mutationLocks.current.add("create");
    setCreatePending(true);
    try {
      const response = await fetch(`/api/agents/rooms?${query}`, {
        body: JSON.stringify({ name, agentIds: picked }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = await response.json().catch(() => null) as { room?: RoomSummary; error?: string } | null;
      if (!response.ok || !body?.room) throw new Error(body?.error || "The room could not be created.");
      setRooms((current) => [body.room as RoomSummary, ...current]);
      setSelected(body.room.roomId);
      setCreating(false);
      setName("");
      setPicked([]);
      toast.success("Room opened. Say something to start the discussion.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The room could not be created.");
    } finally {
      mutationLocks.current.delete("create");
      setCreatePending(false);
    }
  }

  async function act(action: RoomAction) {
    if (!selected || mutationLocks.current.has(selected)) return;
    const roomId = selected;
    const text = draft.trim();
    if (action === "send" && !text) return;
    mutationLocks.current.add(roomId);
    setPending((current) => ({ ...current, [roomId]: action }));
    try {
      const response = await fetch(`/api/agents/rooms/${encodeURIComponent(roomId)}?${query}`, {
        body: JSON.stringify(action === "send"
          ? { action, text, eventId: `hub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` }
          : { action }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(body?.error || "The room did not accept that.");
      if (action === "send") setDrafts((current) => ({ ...current, [roomId]: current[roomId] === draft ? "" : current[roomId] }));
      if (action === "stop") toast.success("Stop requested. In-flight turns are being cancelled.");
      if (action === "disband") {
        toast.success("Room closed.");
        setRooms((current) => current.filter((room) => room.roomId !== roomId));
        setSelected((current) => current === roomId ? null : current);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The room did not accept that.");
    } finally {
      mutationLocks.current.delete(roomId);
      setPending((current) => {
        const next = { ...current };
        delete next[roomId];
        return next;
      });
    }
  }

  return (
    <div className="agent-rooms ui-split">
      <aside className="agent-rooms-list ui-split-list">
        <SectionHeader
          as="h3"
          className="agent-rooms-list-head"
          title={<><Users aria-hidden="true" size={14} /> Rooms</>}
          count={rooms.length}
          // With no rooms yet the blank pane carries the one "New room" call to
          // action, so the list head only shows the toggle once it has rows to
          // sit above (or a form to cancel).
          actions={rooms.length > 0 || creating ? (
            <button className="soft-button" disabled={members.length < 2 || createPending} onClick={() => setCreating((value) => !value)} type="button" title={members.length < 2 ? "You need at least two agents with their own profile to open a room" : "Open a room"}>
              {creating ? <X aria-hidden="true" size={13} /> : <Plus aria-hidden="true" size={13} />} {creating ? "Cancel" : "New room"}
            </button>
          ) : undefined}
        />
        {creating ? (
          <Panel as="form" pad="sm" className="agent-rooms-create" onSubmit={(event) => { event.preventDefault(); void create(); }}>
            <TextField aria-label="Room name" disabled={createPending} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="What is this room for?" value={name} />
            <fieldset disabled={createPending}>
              <legend className="ui-label">Members (2–6)</legend>
              {members.map((member) => (
                <label className="agent-rooms-member" key={member.agentId}>
                  <input
                    checked={picked.includes(member.agentId)}
                    disabled={picked.length >= 6 && !picked.includes(member.agentId)}
                    onChange={(event) => setPicked((current) => event.target.checked
                      ? [...current, member.agentId].slice(0, 6)
                      : current.filter((id) => id !== member.agentId))}
                    type="checkbox"
                  />
                  <span>{member.displayName}</span>
                  <code>@{member.slug}</code>
                </label>
              ))}
            </fieldset>
            <button className="primary-button" disabled={createPending || !name.trim() || picked.length < 2} type="submit">
              {createPending ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : null} Open room
            </button>
          </Panel>
        ) : null}
        {rooms.length === 0 && !creating ? (
          <p className="agent-rooms-empty">No rooms yet.</p>
        ) : (
          <TileList as="ul">
            {rooms.map((room, index) => (
              <li key={room.roomId}>
                <Tile
                  className="agent-rooms-item"
                  size="sm"
                  index={index}
                  aria-current={selected === room.roomId}
                  onClick={() => setSelected(room.roomId)}
                  title={room.name}
                  description={room.members.map((member) => member.displayName).join(", ")}
                  clamp={1}
                  trailing={<Pill tone={statusTone(room.status)} dot data-status={room.status}>{room.status}</Pill>}
                />
              </li>
            ))}
          </TileList>
        )}
      </aside>
      <Panel pad="none" className="agent-rooms-room ui-split-detail">
        {readError ? (
          <Note tone="attention" className="agent-rooms-alert" role="alert">
            <p>{readError} {view?.room.roomId === selected ? "Showing the last loaded messages." : ""}</p>
            <button className="soft-button" disabled={refreshing} onClick={() => refreshRef.current?.()} type="button">{refreshing ? "Retrying…" : "Retry"}</button>
          </Note>
        ) : null}
        {!selected ? (
          <EmptyState
            tone="plain"
            className="agent-rooms-blank"
            icon={<Users aria-hidden="true" size={20} />}
            title={rooms.length === 0 ? "Open your first room" : "Pick a room"}
            description="Two to six of your agents talk it through. You watch, and steer whenever you like."
            actions={rooms.length === 0 && !creating ? (
              <button className="secondary-button" disabled={members.length < 2 || createPending} onClick={() => setCreating(true)} type="button" title={members.length < 2 ? "You need at least two agents with their own profile to open a room" : undefined}>
                <Plus aria-hidden="true" size={14} /> New room
              </button>
            ) : undefined}
          />
        ) : !view || view.room.roomId !== selected ? (
          readError ? null : <p className="agent-rooms-status" role="status"><LoaderCircle aria-hidden="true" className="spin" size={14} /> Loading the room…</p>
        ) : (
          <>
            <header className="agent-rooms-room-head ui-band">
              <div className="agent-rooms-room-title">
                <h2>{view.room.name}</h2>
                <p>{view.room.members.map((member) => member.displayName).join(" · ")} <Pill tone={statusTone(view.room.status)} dot data-status={view.room.status}>{view.room.status}</Pill></p>
              </div>
              <div className="agent-rooms-room-actions">
                <button className="soft-button" disabled={busy !== null || view.room.disbanded} onClick={() => void act("stop")} type="button" title="Cancel the turns in flight">
                  <Square aria-hidden="true" size={12} /> Stop
                </button>
                <button className="soft-button" disabled={busy !== null || view.room.disbanded} onClick={() => { if (window.confirm("Close this room? Its log stays readable on the runtime.")) void act("disband"); }} type="button">
                  Close room
                </button>
              </div>
            </header>
            <ol className="agent-rooms-log" aria-label={`${view.room.name} messages`} ref={logRef} onScroll={(event) => {
              const node = event.currentTarget;
              followLog.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
            }}>
              {view.events.length === 0 ? <li className="agent-rooms-quiet">Nothing said yet.</li> : null}
              {view.events.map((event) => {
                const text = eventText(event);
                const label = kindLabel(event.kind);
                if (!text && !label) return null;
                return (
                  <li className="agent-rooms-event" data-kind={event.kind} key={`${event.seq}-${event.eventId}`}>
                    <div className="agent-rooms-event-head">
                      <strong>{eventSpeaker(event, view.room)}</strong>
                      {label ? <span className="agent-rooms-event-kind">{label}</span> : null}
                      {event.createdAt ? <time dateTime={new Date(event.createdAt * 1000).toISOString()}>{new Date(event.createdAt * 1000).toLocaleTimeString()}</time> : null}
                    </div>
                    {text ? <p>{text}</p> : null}
                  </li>
                );
              })}
            </ol>
            {view.hasMore ? <div className="agent-rooms-more"><button className="soft-button" disabled={refreshing} onClick={() => refreshRef.current?.()} type="button">{refreshing ? "Loading messages…" : "Load next messages"}</button></div> : null}
            <form className="agent-rooms-send" onSubmit={(event) => { event.preventDefault(); void act("send"); }}>
              <TextAreaField
                aria-label="Say something to the room"
                disabled={view.room.disbanded || busy === "send"}
                maxLength={8000}
                onChange={(event) => setDrafts((current) => ({ ...current, [selected]: event.target.value }))}
                onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }}
                placeholder="Say something to the room. Mention @name to pull an agent in."
                rows={2}
                value={draft}
              />
              <button className="primary-button" disabled={view.room.disbanded || busy !== null || !draft.trim()} type="submit">
                {busy === "send" ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : null} Send
              </button>
            </form>
          </>
        )}
      </Panel>
    </div>
  );
}
