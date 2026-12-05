import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hubNotificationKindCopy,
  markFeedAllRead,
  normalizeHubNotificationsFeed,
} from "@/features/office/notifications/hubNotifications";
import { useHubNotifications } from "@/features/office/hooks/useHubNotifications";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";

const row = (overrides: Record<string, unknown> = {}) => ({
  id: "n-1",
  eventKind: "task_blocked_needs_input",
  title: "Deploy is blocked",
  body: "Needs a credential.",
  hubLink: "/tasks",
  status: "sent",
  errorCode: null,
  readAt: null,
  createdAt: "2026-08-25T10:00:00+00:00",
  ...overrides,
});

describe("normalizeHubNotificationsFeed", () => {
  it("passes well-formed rows through and keeps the unread count", () => {
    const feed = normalizeHubNotificationsFeed({
      notifications: [row(), row({ id: "n-2", readAt: "2026-08-25T11:00:00+00:00" })],
      unread: 1,
    });
    expect(feed.notifications).toHaveLength(2);
    expect(feed.notifications[0]).toEqual(row());
    expect(feed.notifications[1].readAt).toBe("2026-08-25T11:00:00+00:00");
    expect(feed.unread).toBe(1);
  });

  it("drops malformed rows and coerces a bad unread to 0", () => {
    const feed = normalizeHubNotificationsFeed({
      notifications: ["not a row", { no: "id" }, row()],
      unread: "many",
    });
    expect(feed.notifications).toHaveLength(1);
    expect(feed.unread).toBe(0);
  });

  it("treats a shapeless payload as an empty feed", () => {
    for (const value of [null, undefined, [], "text", {}]) {
      expect(normalizeHubNotificationsFeed(value)).toEqual({
        notifications: [],
        unread: 0,
      });
    }
  });
});

describe("hubNotificationKindCopy", () => {
  it("mirrors the hub's kind copy and falls back for unknown kinds", () => {
    expect(hubNotificationKindCopy("task_blocked_needs_input")).toBe(
      "Agent needs your input"
    );
    expect(hubNotificationKindCopy("agent_run_failed")).toBe("Agent run failed");
    expect(hubNotificationKindCopy("something_new")).toBe("Notification");
  });
});

describe("markFeedAllRead", () => {
  it("stamps unread rows, keeps existing read stamps, and zeroes unread", () => {
    const feed = normalizeHubNotificationsFeed({
      notifications: [row(), row({ id: "n-2", readAt: "2026-08-25T11:00:00+00:00" })],
      unread: 1,
    });
    const marked = markFeedAllRead(feed, "2026-08-25T12:00:00+00:00");
    expect(marked.unread).toBe(0);
    expect(marked.notifications[0].readAt).toBe("2026-08-25T12:00:00+00:00");
    expect(marked.notifications[1].readAt).toBe("2026-08-25T11:00:00+00:00");
  });
});

describe("useHubNotifications", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type FrameHandler = (event: {
    type: "event";
    event: string;
    payload?: unknown;
  }) => void;

  const fakeClient = (
    call: ReturnType<typeof vi.fn>,
    handlers: Set<FrameHandler> = new Set(),
  ) =>
    ({
      call,
      onEvent: (handler: FrameHandler) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    } as unknown as GatewayClient);

  it("fetches on mount and schedules the bell's 60s poll", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    const call = vi.fn(async () => ({ notifications: [row()], unread: 1 }));
    const view = renderHook(() =>
      useHubNotifications({ client: fakeClient(call), status: "connected", enabled: true })
    );
    await waitFor(() => expect(view.result.current.unread).toBe(1));
    expect(call).toHaveBeenCalledWith("notifications.list", {});
    expect(view.result.current.notifications).toHaveLength(1);
    expect(
      intervalSpy.mock.calls.some(([, delay]) => delay === 60_000),
      "polls on the hub bell's 60s cadence"
    ).toBe(true);
  });

  it("never touches the gateway without the capability", async () => {
    const call = vi.fn(async () => ({ notifications: [row()], unread: 1 }));
    const view = renderHook(() =>
      useHubNotifications({ client: fakeClient(call), status: "connected", enabled: false })
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(call).not.toHaveBeenCalled();
    expect(view.result.current.notifications).toEqual([]);
    expect(view.result.current.unread).toBe(0);
    act(() => view.result.current.markAllRead());
    expect(call).not.toHaveBeenCalled();
  });

  it("markAllRead clears optimistically and posts notifications.markAllRead", async () => {
    const call = vi.fn(async (method: string) =>
      method === "notifications.list"
        ? { notifications: [row()], unread: 1 }
        : { ok: true, marked: 1 }
    );
    const view = renderHook(() =>
      useHubNotifications({ client: fakeClient(call), status: "connected", enabled: true })
    );
    await waitFor(() => expect(view.result.current.unread).toBe(1));
    act(() => view.result.current.markAllRead());
    expect(view.result.current.unread).toBe(0);
    expect(view.result.current.notifications[0].readAt).not.toBeNull();
    expect(call).toHaveBeenCalledWith("notifications.markAllRead", {});
  });

  it("refreshes immediately on the notifications changed event", async () => {
    const handlers = new Set<FrameHandler>();
    let unreadValue = 1;
    const call = vi.fn(async () => ({
      notifications: [row()],
      unread: unreadValue,
    }));
    // One stable client instance: a per-render client identity would churn
    // the hook's effects and re-subscribe on every render.
    const client = fakeClient(call, handlers);
    const view = renderHook(() =>
      useHubNotifications({ client, status: "connected", enabled: true })
    );
    await waitFor(() => expect(view.result.current.unread).toBe(1));
    expect(handlers.size).toBe(1);
    call.mockClear();

    // Unrelated frames and other kinds never trigger a re-list.
    act(() => {
      for (const handler of handlers) {
        handler({ type: "event", event: "chat", payload: { kind: "changed" } });
        handler({ type: "event", event: "notifications", payload: { kind: "other" } });
      }
    });
    expect(call).not.toHaveBeenCalled();

    // The changed nudge re-lists right away — no poll tick involved — and the
    // fresh feed lands in state.
    unreadValue = 2;
    act(() => {
      for (const handler of handlers) {
        handler({ type: "event", event: "notifications", payload: { kind: "changed" } });
      }
    });
    expect(call).toHaveBeenCalledWith("notifications.list", {});
    await waitFor(() => expect(view.result.current.unread).toBe(2));
  });

  it("does not subscribe to gateway events without the capability", async () => {
    const handlers = new Set<FrameHandler>();
    const call = vi.fn(async () => ({ notifications: [row()], unread: 1 }));
    const client = fakeClient(call, handlers);
    renderHook(() =>
      useHubNotifications({ client, status: "connected", enabled: false })
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handlers.size).toBe(0);
    expect(call).not.toHaveBeenCalled();
  });

  it("keeps the last feed when a refresh fails", async () => {
    let shouldFail = false;
    const call = vi.fn(async () => {
      if (shouldFail) throw new Error("bridge down");
      return { notifications: [row()], unread: 1 };
    });
    const view = renderHook(() =>
      useHubNotifications({ client: fakeClient(call), status: "connected", enabled: true })
    );
    await waitFor(() => expect(view.result.current.unread).toBe(1));
    shouldFail = true;
    // The failure path never touches state, so no act() wrapper is needed.
    await view.result.current.refresh();
    expect(view.result.current.unread).toBe(1);
    expect(view.result.current.notifications).toHaveLength(1);
  });
});
