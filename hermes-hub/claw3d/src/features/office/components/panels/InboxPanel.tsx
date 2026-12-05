"use client";

import { useMemo } from "react";

import type { AgentState } from "@/features/agents/state/store";
import {
  hubNotificationKindCopy,
  type HubNotification,
} from "@/features/office/notifications/hubNotifications";

const formatRelativeTime = (timestampMs: number | null) => {
  if (!timestampMs) return "No output yet";
  const deltaMs = Date.now() - timestampMs;
  if (deltaMs < 60_000) return "Just now";
  if (deltaMs < 3_600_000) return `${Math.max(1, Math.floor(deltaMs / 60_000))}m ago`;
  if (deltaMs < 86_400_000) return `${Math.max(1, Math.floor(deltaMs / 3_600_000))}h ago`;
  return `${Math.max(1, Math.floor(deltaMs / 86_400_000))}d ago`;
};

const formatNotificationTime = (iso: string) => {
  const parsed = Date.parse(iso);
  // An unparsable timestamp reads as fresh rather than as a missing result.
  return Number.isFinite(parsed) ? formatRelativeTime(parsed) : "Just now";
};

export function InboxPanel({
  agents,
  onSelectAgent,
  notifications = null,
  notificationsUnread = 0,
  onMarkAllNotificationsRead,
}: {
  agents: AgentState[];
  onSelectAgent: (agentId: string) => void;
  /** Hub notification rail rows; null means the gateway has no "notifications" capability and the section stays hidden. */
  notifications?: HubNotification[] | null;
  notificationsUnread?: number;
  onMarkAllNotificationsRead?: () => void;
}) {
  const sortedAgents = useMemo(
    () =>
      [...agents].sort(
        (left, right) =>
          (right.lastAssistantMessageAt ?? 0) - (left.lastAssistantMessageAt ?? 0) ||
          left.name.localeCompare(right.name)
      ),
    [agents]
  );

  return (
    <section className="flex h-full min-h-0 flex-col">
      <div className="border-b border-cyan-500/10 px-4 py-3">
        <div className="font-mono text-[11px] uppercase tracking-[0.22em] text-white/70">
          Results Center
        </div>
        <div className="mt-1 font-mono text-[11px] text-white/40">
          Latest assistant output from every desk.
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {notifications !== null ? (
          <div className="mb-3 border-b border-cyan-500/10 pb-3">
            <div className="flex items-center justify-between px-2 pb-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.22em] text-white/50">
                Notifications
                {notificationsUnread > 0 ? (
                  <span className="ml-2 rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] normal-case tracking-[0.12em] text-cyan-300">
                    {notificationsUnread > 99 ? "99+" : notificationsUnread}
                  </span>
                ) : null}
              </span>
              {notificationsUnread > 0 && onMarkAllNotificationsRead ? (
                <button
                  type="button"
                  onClick={onMarkAllNotificationsRead}
                  className="rounded border border-cyan-500/20 bg-[var(--info-soft)] px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.12em] text-cyan-200 transition-colors hover:border-cyan-400/40 hover:text-cyan-100"
                >
                  Mark all read
                </button>
              ) : null}
            </div>
            {notifications.length === 0 ? (
              <div className="px-2 py-2 font-mono text-[11px] text-white/35">
                Nothing yet. Finished routines, blocked tasks, and failed runs will land here.
              </div>
            ) : (
              notifications.map((row) => (
                <div
                  key={row.id}
                  className="mb-2 flex w-full flex-col rounded border border-white/8 bg-white/[0.03] px-3 py-2.5 last:mb-0"
                >
                  <div className="flex items-center gap-2">
                    {!row.readAt ? (
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-[var(--info)]"
                        aria-label="Unread"
                      />
                    ) : null}
                    <span
                      className={`min-w-0 flex-1 truncate font-mono text-[12px] leading-5 ${
                        row.readAt ? "text-white/50" : "text-white/85"
                      }`}
                    >
                      {row.title}
                    </span>
                  </div>
                  <div className="mt-1 font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
                    {hubNotificationKindCopy(row.eventKind)}
                    {" · "}
                    {formatNotificationTime(row.createdAt)}
                  </div>
                </div>
              ))
            )}
          </div>
        ) : null}

        {sortedAgents.length === 0 ? (
          <div className="px-2 py-6 font-mono text-[11px] text-white/35">
            No agents are connected yet.
          </div>
        ) : (
          sortedAgents.map((agent) => {
            const preview = agent.latestPreview?.trim() || "No completed assistant output yet.";
            const isRunning = agent.status === "running";
            return (
              <button
                key={agent.agentId}
                type="button"
                onClick={() => onSelectAgent(agent.agentId)}
                className="mb-2 flex w-full flex-col rounded border border-white/8 bg-white/[0.03] px-3 py-3 text-left transition-colors hover:border-cyan-400/25 hover:bg-cyan-500/[0.05]"
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      isRunning ? "bg-[var(--positive)]" : "bg-amber-400/80"
                    }`}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-white/85">
                    {agent.name || agent.agentId}
                  </span>
                  {agent.hasUnseenActivity ? (
                    <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.12em] text-cyan-300">
                      New
                    </span>
                  ) : null}
                </div>
                <div className="mt-2 line-clamp-3 font-mono text-[12px] leading-5 text-white/70">
                  {preview}
                </div>
                <div className="mt-3 font-mono text-[10px] uppercase tracking-[0.16em] text-white/35">
                  {formatRelativeTime(agent.lastAssistantMessageAt)}
                </div>
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
