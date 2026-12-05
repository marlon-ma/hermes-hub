import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  mergeRunHistory,
  normalizeHubActivity,
  type HubActivityRun,
} from "@/features/office/history/hubActivity";
import { useHubActivity } from "@/features/office/hooks/useHubActivity";
import type { RunRecord } from "@/features/office/hooks/useRunLog";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";

const row = (overrides: Record<string, unknown> = {}): HubActivityRun =>
  ({
    id: "t_fix#3",
    taskId: "t_fix",
    runRef: 3,
    title: "Fix the build",
    assignee: "researcher",
    status: "completed",
    outcome: "ok",
    error: null,
    startedAt: "2026-08-25T10:00:00+00:00",
    finishedAt: "2026-08-25T10:05:00+00:00",
    sessionId: "agent:researcher:main",
    ...overrides,
  } as HubActivityRun);

const sessionRun = (overrides: Partial<RunRecord> = {}): RunRecord => ({
  runId: "run-1",
  agentId: "researcher",
  agentName: "researcher",
  startedAt: Date.parse("2026-08-25T10:02:00+00:00"),
  endedAt: Date.parse("2026-08-25T10:03:00+00:00"),
  outcome: "ok",
  trigger: "user",
  ...overrides,
});

describe("normalizeHubActivity", () => {
  it("passes well-formed rows through", () => {
    const runs = normalizeHubActivity({
      activity: [row(), row({ id: "t_run", taskId: "t_run", runRef: null, outcome: null })],
    });
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual(row());
    expect(runs[1].runRef).toBeNull();
    expect(runs[1].outcome).toBeNull();
  });

  it("drops malformed rows and coerces odd field shapes", () => {
    const runs = normalizeHubActivity({
      activity: [
        "not a row",
        { id: "x" }, // no taskId/title
        row({ runRef: "3", outcome: "maybe", status: null }),
      ],
    });
    expect(runs).toHaveLength(1);
    expect(runs[0].runRef).toBeNull();
    expect(runs[0].outcome).toBeNull();
    expect(runs[0].status).toBe("unknown");
  });

  it("treats a shapeless payload as an empty feed", () => {
    for (const value of [null, undefined, [], "text", {}]) {
      expect(normalizeHubActivity(value)).toEqual([]);
    }
  });
});

describe("mergeRunHistory", () => {
  it("maps durable rows onto the audit log shape", () => {
    const merged = mergeRunHistory([], [row()]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      runId: "hub:t_fix#3",
      agentId: "researcher",
      agentName: "researcher",
      outcome: "ok",
      trigger: "task",
      source: "hub",
      taskTitle: "Fix the build",
    });
    expect(merged[0].startedAt).toBe(Date.parse("2026-08-25T10:00:00+00:00"));
    expect(merged[0].endedAt).toBe(Date.parse("2026-08-25T10:05:00+00:00"));
  });

  it("keeps a running durable row open and drops rows with no start", () => {
    const merged = mergeRunHistory(
      [],
      [
        row({ id: "t_run", taskId: "t_run", outcome: null, finishedAt: null }),
        row({ id: "t_lost", taskId: "t_lost", startedAt: null, finishedAt: null }),
      ]
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].endedAt).toBeNull();
    expect(merged[0].outcome).toBeNull();
  });

  it("durable rows win over session records for the same execution", () => {
    const merged = mergeRunHistory(
      [sessionRun({ runId: "agent:researcher:main" }), sessionRun({ runId: "run-other" })],
      [row()]
    );
    expect(merged).toHaveLength(2);
    expect(merged.filter((run) => run.source === "hub")).toHaveLength(1);
    expect(merged.some((run) => run.runId === "run-other")).toBe(true);
    expect(merged.some((run) => run.runId === "agent:researcher:main")).toBe(false);
  });

  it("sorts the merged feed newest first and tags session rows", () => {
    const merged = mergeRunHistory(
      [sessionRun({ runId: "run-late", startedAt: Date.parse("2026-08-25T11:00:00+00:00") })],
      [row()]
    );
    expect(merged.map((run) => run.runId)).toEqual(["run-late", "hub:t_fix#3"]);
    expect(merged[0]).toMatchObject({ source: "session", taskTitle: null, trigger: "user" });
  });

  it("with no durable feed it is just the session log in audit shape", () => {
    const merged = mergeRunHistory([sessionRun()], []);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ runId: "run-1", source: "session" });
  });
});

describe("useHubActivity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const fakeClient = (call: ReturnType<typeof vi.fn>) =>
    ({ call } as unknown as GatewayClient);

  it("fetches on mount and schedules the 60s poll", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    const call = vi.fn(async () => ({ activity: [row()] }));
    const view = renderHook(() =>
      useHubActivity({ client: fakeClient(call), status: "connected", enabled: true })
    );
    await waitFor(() => expect(view.result.current.runs).toHaveLength(1));
    expect(call).toHaveBeenCalledWith("activity.list", {});
    expect(view.result.current.runs[0]).toEqual(row());
    expect(
      intervalSpy.mock.calls.some(([, delay]) => delay === 60_000),
      "polls on the bridge's 60s cadence"
    ).toBe(true);
  });

  it("never touches the gateway without the capability", async () => {
    const call = vi.fn(async () => ({ activity: [row()] }));
    const view = renderHook(() =>
      useHubActivity({ client: fakeClient(call), status: "connected", enabled: false })
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(call).not.toHaveBeenCalled();
    expect(view.result.current.runs).toEqual([]);
  });

  it("keeps the last feed when a refresh fails", async () => {
    let shouldFail = false;
    const call = vi.fn(async () => {
      if (shouldFail) throw new Error("bridge down");
      return { activity: [row()] };
    });
    const view = renderHook(() =>
      useHubActivity({ client: fakeClient(call), status: "connected", enabled: true })
    );
    await waitFor(() => expect(view.result.current.runs).toHaveLength(1));
    shouldFail = true;
    // The failure path never touches state, so no act() wrapper is needed.
    await view.result.current.refresh();
    expect(view.result.current.runs).toHaveLength(1);
  });
});
