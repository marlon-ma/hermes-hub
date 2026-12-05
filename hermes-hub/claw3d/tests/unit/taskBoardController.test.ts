import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

import type { AgentState } from "@/features/agents/state/store";
import type { OfficeStandupController } from "@/features/office/hooks/useOfficeStandupController";
import type { RunRecord } from "@/features/office/hooks/useRunLog";
import {
  deriveFallbackChatCard,
  deriveRecoveredAgentRequestCard,
  deriveLiveSessionTaskCard,
  isActionableTaskRequest,
  parseExplicitTaskEvent,
  syncCardWithLinkedRun,
  useTaskBoardController,
} from "@/features/office/tasks/useTaskBoardController";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";
import { StudioSettingsCoordinator } from "@/lib/studio/coordinator";
import {
  defaultStudioSettings,
  sanitizeStudioSettings,
} from "@/lib/studio/settings";
import {
  archiveSharedTaskRecord,
  listSharedTaskRecords,
  upsertSharedTaskRecord,
} from "@/lib/tasks/shared-store-client";

vi.mock("@/lib/tasks/shared-store-client", () => {
  class TaskStoreRequestError extends Error {
    status: number;

    constructor(message: string, status: number) {
      super(message);
      this.name = "TaskStoreRequestError";
      this.status = status;
    }
  }
  return {
    TaskStoreRequestError,
    listSharedTaskRecords: vi.fn(async () => []),
    upsertSharedTaskRecord: vi.fn(
      async (task: Record<string, unknown>) => ({ ...task, history: [] }),
    ),
    archiveSharedTaskRecord: vi.fn(async (id: string) => ({
      id,
      title: "Archived",
      description: "",
      status: "todo",
      source: "claw3d_manual",
      sourceEventId: null,
      assignedAgentId: null,
      createdAt: "2026-08-25T10:00:00.000Z",
      updatedAt: "2026-08-25T10:00:00.000Z",
      playbookJobId: null,
      runId: null,
      channel: null,
      externalThreadId: null,
      lastActivityAt: null,
      notes: [],
      isArchived: true,
      isInferred: false,
      history: [],
    })),
  };
});

const makeAgent = (overrides: Partial<AgentState> = {}) =>
  ({
    agentId: "agent-1",
    name: "Agent One",
    sessionKey: "agent:agent-1:main",
    awaitingUserInput: false,
    ...overrides,
  }) as AgentState;

describe("task board controller helpers", () => {
  it("parses explicit OpenClaw task events", () => {
    const parsed = parseExplicitTaskEvent({
      type: "event",
      event: "task_status_changed",
      seq: 42,
      payload: {
        taskId: "task-42",
        title: "Ship the kanban board",
        status: "review",
        assignedAgentId: "agent-1",
        runId: "run-1",
      },
    });

    expect(parsed).toEqual(
      expect.objectContaining({
        taskId: "task-42",
        title: "Ship the kanban board",
        status: "review",
        assignedAgentId: "agent-1",
        runId: "run-1",
        sourceEventId: "task_status_changed:42",
      }),
    );
  });

  it("derives fallback cards from user chat requests", () => {
    const card = deriveFallbackChatCard(
      {
        type: "event",
        event: "chat",
        payload: {
          sessionKey: "agent:agent-1:main",
          seq: 7,
          channel: "telegram",
          message: {
            role: "user",
            content: [{ type: "text", text: "Create a website for me." }],
          },
        },
      },
      [makeAgent()],
    );

    expect(card).toEqual(
      expect.objectContaining({
        id: "chat:agent:agent-1:main:7",
        title: "Create a website for me.",
        assignedAgentId: "agent-1",
        channel: "telegram",
        source: "fallback_inferred",
      }),
    );
  });

  it("treats plain inbound user asks as live session tasks", () => {
    const card = deriveLiveSessionTaskCard(
      {
        type: "event",
        event: "chat",
        payload: {
          sessionKey: "agent:agent-1:main",
          seq: 8,
          channel: "telegram",
          message: {
            role: "user",
            content: [{ type: "text", text: "Can you check the latest news on OpenClaw?" }],
          },
        },
      },
      [makeAgent()],
    );

    expect(card).toEqual(
      expect.objectContaining({
        id: "chat:agent:agent-1:main:8",
        title: "Can you check the latest news on OpenClaw?",
        assignedAgentId: "agent-1",
        channel: "telegram",
        externalThreadId: "agent:agent-1:main",
        source: "openclaw_event",
        isInferred: false,
      }),
    );
  });

  it("filters conversational messages out of task capture", () => {
    expect(isActionableTaskRequest("?")).toBe(false);
    expect(isActionableTaskRequest("are you there")).toBe(false);
    expect(isActionableTaskRequest("thanks")).toBe(false);
    expect(isActionableTaskRequest("Can you research about Paul Brady in Tulsa, OK?")).toBe(
      true
    );
  });

  it("accepts messages with common verb typos", () => {
    expect(isActionableTaskRequest("Rearch who is Luke the dev")).toBe(true);
    expect(isActionableTaskRequest("Reserch best practices for React")).toBe(true);
    expect(isActionableTaskRequest("Resarch the latest trends")).toBe(true);
  });

  it("accepts 5+ word messages without punctuation", () => {
    expect(isActionableTaskRequest("do a deep dive into kubernetes networking")).toBe(true);
    expect(isActionableTaskRequest("check the logs from last deployment")).toBe(true);
  });

  it("rejects very short non-verb messages", () => {
    expect(isActionableTaskRequest("ok sure")).toBe(false);
    expect(isActionableTaskRequest("hi")).toBe(false);
  });

  it("recovers latest user asks from agent transcript history", () => {
    const card = deriveRecoveredAgentRequestCard(
      makeAgent({
        lastActivityAt: Date.parse("2026-03-30T20:00:00.000Z"),
        transcriptEntries: [
          {
            entryId: "assistant-1",
            role: "assistant",
            kind: "assistant",
            text: "Sure, I'll check.",
            sessionKey: "agent:agent-1:main",
            runId: "run-1",
            source: "history",
            timestampMs: Date.parse("2026-03-30T20:00:05.000Z"),
            sequenceKey: 2,
            confirmed: true,
            fingerprint: "assistant-1",
          },
          {
            entryId: "user-1",
            role: "user",
            kind: "user",
            text: "Can you check the latest news on OpenClaw?",
            sessionKey: "agent:agent-1:main",
            runId: null,
            source: "history",
            timestampMs: Date.parse("2026-03-30T20:00:00.000Z"),
            sequenceKey: 1,
            confirmed: true,
            fingerprint: "user-1",
          },
        ],
      }),
    );

    expect(card).toEqual(
      expect.objectContaining({
        id: "history:agent:agent-1:main:1",
        title: "Can you check the latest news on OpenClaw?",
        assignedAgentId: "agent-1",
        externalThreadId: "agent:agent-1:main",
        source: "openclaw_event",
        isInferred: false,
      }),
    );
  });

  it("does not recover conversational transcript entries as tasks", () => {
    const card = deriveRecoveredAgentRequestCard(
      makeAgent({
        lastActivityAt: Date.parse("2026-03-30T20:00:00.000Z"),
        transcriptEntries: [
          {
            entryId: "user-1",
            role: "user",
            kind: "user",
            text: "are you there",
            sessionKey: "agent:agent-1:main",
            runId: null,
            source: "history",
            timestampMs: Date.parse("2026-03-30T20:00:00.000Z"),
            sequenceKey: 1,
            confirmed: true,
            fingerprint: "user-1",
          },
        ],
      }),
    );

    expect(card).toBeNull();
  });

  it("updates linked run cards to done or blocked", () => {
    const baseCard = {
      id: "task-1",
      title: "Review patch",
      description: "",
      status: "in_progress" as const,
      source: "claw3d_manual" as const,
      sourceEventId: null,
      assignedAgentId: "agent-1",
      createdAt: "2026-03-29T10:00:00.000Z",
      updatedAt: "2026-03-29T10:00:00.000Z",
      playbookJobId: null,
      runId: "run-1",
      channel: null,
      externalThreadId: null,
      lastActivityAt: null,
      notes: [],
      isArchived: false,
      isInferred: false,
    };
    const okRun: RunRecord = {
      runId: "run-1",
      agentId: "agent-1",
      agentName: "Agent One",
      startedAt: Date.parse("2026-03-29T10:00:00.000Z"),
      endedAt: Date.parse("2026-03-29T10:03:00.000Z"),
      outcome: "ok",
      trigger: "user",
    };
    const errorRun: RunRecord = {
      ...okRun,
      outcome: "error",
    };

    expect(syncCardWithLinkedRun(baseCard, [okRun]).status).toBe("review");
    expect(syncCardWithLinkedRun(baseCard, [errorRun]).status).toBe("blocked");
  });
});

const makeBridgeCard = (overrides: Record<string, unknown> = {}) => ({
  id: "task-101",
  title: "Bridge card",
  description: "",
  status: "todo",
  assignedAgentId: null,
  createdAt: "2026-08-25T10:00:00.000Z",
  updatedAt: "2026-08-25T10:00:00.000Z",
  lastActivityAt: null,
  runId: null,
  notes: [],
  archived: false,
  ...overrides,
});

type GatewayCallHandlers = Record<string, (params: unknown) => unknown>;

const makeCoordinator = () => {
  const response = () => ({
    settings: sanitizeStudioSettings(defaultStudioSettings()),
  });
  const coordinator = new StudioSettingsCoordinator(
    {
      fetchSettings: vi.fn(async () => response()),
      updateSettings: vi.fn(async () => response()),
    },
    0,
  );
  const schedulePatch = vi.spyOn(coordinator, "schedulePatch");
  return { coordinator, schedulePatch };
};

const renderController = ({
  supportsTasks,
  handlers = {},
  agents = [],
  helloMethods,
}: {
  supportsTasks: boolean;
  handlers?: GatewayCallHandlers;
  agents?: AgentState[];
  /** Methods the stub gateway's hello advertises (features.methods). */
  helloMethods?: string[];
}) => {
  const allHandlers: GatewayCallHandlers = {
    "tasks.list": () => ({ tasks: [] }),
    ...handlers,
  };
  const call = vi.fn(async (method: string, _params?: unknown) => {
    const handler = allHandlers[method];
    if (!handler) throw new Error(`unexpected gateway call: ${method}`);
    return handler(_params);
  });
  const getLastHello = helloMethods
    ? () => ({ type: "hello-ok", protocol: 3, features: { methods: helloMethods } })
    : undefined;
  const client = { call, getLastHello } as unknown as GatewayClient;
  const { coordinator, schedulePatch } = makeCoordinator();
  const standup = { config: null } as unknown as OfficeStandupController;
  const view = renderHook(() =>
    useTaskBoardController({
      gatewayUrl: "ws://gateway.test",
      settingsCoordinator: coordinator,
      client,
      status: "connected",
      cronEnabled: false,
      agents,
      runLog: [],
      standup,
      supportsTasks,
    }),
  );
  return { view, call, schedulePatch };
};

const flushAsync = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe("useTaskBoardController with the tasks capability (hub mode)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls tasks.list as the only list source and skips the store and settings mirror", async () => {
    vi.useFakeTimers();
    const { view, call, schedulePatch } = renderController({
      supportsTasks: true,
      handlers: { "tasks.list": () => ({ tasks: [makeBridgeCard()] }) },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(call.mock.calls.some((entry) => entry[0] === "tasks.list")).toBe(
      true,
    );
    expect(
      view.result.current.state.cards.some((card) => card.id === "task-101"),
    ).toBe(true);

    // With the capability, changed events are the fast path: the background
    // poll relaxes to the 20s safety net and no longer fires at 4s.
    call.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_100);
    });
    expect(call.mock.calls.some((entry) => entry[0] === "tasks.list")).toBe(
      false,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(call.mock.calls.some((entry) => entry[0] === "tasks.list")).toBe(
      true,
    );

    expect(listSharedTaskRecords).not.toHaveBeenCalled();
    expect(schedulePatch).not.toHaveBeenCalled();
  });

  it("refreshes 500ms after a tasks changed event, coalescing bursts", async () => {
    vi.useFakeTimers();
    const { view, call } = renderController({
      supportsTasks: true,
      handlers: { "tasks.list": () => ({ tasks: [makeBridgeCard()] }) },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    call.mockClear();

    act(() => {
      view.result.current.ingestGatewayEvent({
        type: "event",
        event: "tasks",
        payload: { kind: "changed" },
      });
      view.result.current.ingestGatewayEvent({
        type: "event",
        event: "tasks",
        payload: { kind: "changed" },
      });
    });
    expect(call.mock.calls.some((entry) => entry[0] === "tasks.list")).toBe(
      false,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(
      call.mock.calls.filter((entry) => entry[0] === "tasks.list"),
    ).toHaveLength(1);
  });

  it("routes manual card creation through tasks.create", async () => {
    const { view, call } = renderController({
      supportsTasks: true,
      handlers: {
        "tasks.create": () =>
          makeBridgeCard({ id: "task-201", title: "Ship it" }),
      },
    });
    await flushAsync();

    const created: { card: { id: string } | null } = { card: null };
    await act(async () => {
      created.card = await view.result.current.createManualCard({
        title: "Ship it",
      });
    });

    expect(call).toHaveBeenCalledWith(
      "tasks.create",
      expect.objectContaining({ title: "Ship it" }),
    );
    expect(upsertSharedTaskRecord).not.toHaveBeenCalled();
    expect(created.card?.id).toBe("task-201");
    expect(
      view.result.current.state.cards.some((card) => card.id === "task-201"),
    ).toBe(true);
  });

  it("routes card moves through tasks.update", async () => {
    const { view, call } = renderController({
      supportsTasks: true,
      handlers: {
        "tasks.list": () => ({ tasks: [makeBridgeCard()] }),
        "tasks.update": () => makeBridgeCard({ status: "done" }),
      },
    });
    await flushAsync();

    await act(async () => {
      await view.result.current.moveCard("task-101", "done");
    });

    expect(call).toHaveBeenCalledWith(
      "tasks.update",
      expect.objectContaining({ id: "task-101", status: "done" }),
    );
    expect(upsertSharedTaskRecord).not.toHaveBeenCalled();
    expect(
      view.result.current.state.cards.find((card) => card.id === "task-101")
        ?.status,
    ).toBe("done");
  });

  it("reverts a move the adapter rejects and surfaces the error", async () => {
    const { view } = renderController({
      supportsTasks: true,
      handlers: {
        "tasks.list": () => ({ tasks: [makeBridgeCard()] }),
        "tasks.update": () => {
          throw new Error("unsupported status move: in_progress");
        },
      },
    });
    await flushAsync();

    await act(async () => {
      await view.result.current.moveCard("task-101", "in_progress");
    });

    expect(
      view.result.current.state.cards.find((card) => card.id === "task-101")
        ?.status,
    ).toBe("todo");
    expect(view.result.current.gatewayTasksError).toContain(
      "unsupported status move",
    );
  });

  it("routes card removal through tasks.delete", async () => {
    const { view, call } = renderController({
      supportsTasks: true,
      handlers: {
        "tasks.list": () => ({ tasks: [makeBridgeCard()] }),
        "tasks.delete": () => ({ ok: true, removed: true }),
      },
    });
    await flushAsync();

    await act(async () => {
      await view.result.current.removeCard("task-101");
    });

    expect(call).toHaveBeenCalledWith(
      "tasks.delete",
      expect.objectContaining({ id: "task-101" }),
    );
    expect(archiveSharedTaskRecord).not.toHaveBeenCalled();
    expect(
      view.result.current.state.cards.some((card) => card.id === "task-101"),
    ).toBe(false);
  });

  it("keeps local-only patches off the gateway", async () => {
    const { view, call } = renderController({
      supportsTasks: true,
      handlers: {
        "tasks.list": () => ({ tasks: [makeBridgeCard()] }),
      },
    });
    await flushAsync();
    call.mockClear();

    await act(async () => {
      await view.result.current.updateCard("task-101", {
        runId: "run-9",
        lastActivityAt: "2026-08-25T11:00:00.000Z",
      });
    });

    expect(
      call.mock.calls.some((entry) => entry[0] === "tasks.update"),
    ).toBe(false);
    expect(
      view.result.current.state.cards.find((card) => card.id === "task-101")
        ?.runId,
    ).toBe("run-9");
  });

  it("captures live session requests via tasks.create with office-capture origin", async () => {
    const { view, call } = renderController({
      supportsTasks: true,
      agents: [makeAgent()],
      handlers: {
        "tasks.create": () =>
          makeBridgeCard({
            id: "task-301",
            title: "Can you check the latest news on OpenClaw?",
          }),
      },
    });
    await flushAsync();

    await act(async () => {
      view.result.current.ingestGatewayEvent({
        type: "event",
        event: "chat",
        payload: {
          sessionKey: "agent:agent-1:main",
          seq: 9,
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text: "Can you check the latest news on OpenClaw?",
              },
            ],
          },
        },
      });
    });
    await flushAsync();

    expect(call).toHaveBeenCalledWith(
      "tasks.create",
      expect.objectContaining({
        origin: "office-capture",
        title: "Can you check the latest news on OpenClaw?",
      }),
    );
    expect(upsertSharedTaskRecord).not.toHaveBeenCalled();
    const cards = view.result.current.state.cards;
    expect(cards.some((card) => card.id === "task-301")).toBe(true);
    expect(cards.some((card) => card.id.startsWith("chat:"))).toBe(false);
  });

  it("advertises comment support only when the hello lists tasks.comment", async () => {
    const withComments = renderController({
      supportsTasks: true,
      helloMethods: ["tasks.list", "tasks.comment"],
    });
    await flushAsync();
    expect(withComments.view.result.current.supportsTaskComments).toBe(true);

    const withoutComments = renderController({
      supportsTasks: true,
      helloMethods: ["tasks.list"],
    });
    await flushAsync();
    expect(withoutComments.view.result.current.supportsTaskComments).toBe(false);

    // A gateway with no hello at all (older stub) reads as unsupported.
    const noHello = renderController({ supportsTasks: true });
    await flushAsync();
    expect(noHello.view.result.current.supportsTaskComments).toBe(false);
  });

  it("posts card comments through tasks.comment and surfaces failures", async () => {
    const { view, call } = renderController({
      supportsTasks: true,
      helloMethods: ["tasks.comment"],
      handlers: { "tasks.comment": () => ({ ok: true }) },
    });
    await flushAsync();

    let posted = false;
    await act(async () => {
      posted = await view.result.current.commentOnCard("task-101", "On it.");
    });
    expect(posted).toBe(true);
    expect(call).toHaveBeenCalledWith("tasks.comment", {
      id: "task-101",
      body: "On it.",
    });
    expect(view.result.current.gatewayTasksError).toBeNull();

    const failing = renderController({
      supportsTasks: true,
      helloMethods: ["tasks.comment"],
      handlers: {
        "tasks.comment": () => {
          throw new Error("bridge_error: no such task");
        },
      },
    });
    await flushAsync();
    let failedPost = true;
    await act(async () => {
      failedPost = await failing.view.result.current.commentOnCard("task-x", "hello");
    });
    expect(failedPost).toBe(false);
    expect(failing.view.result.current.gatewayTasksError).toMatch(/no such task/);
  });
});

describe("useTaskBoardController without the tasks capability (standalone)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the 4s poll cadence and ignores tasks changed events", async () => {
    vi.useFakeTimers();
    const { view, call } = renderController({ supportsTasks: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    call.mockClear();
    vi.mocked(listSharedTaskRecords).mockClear();

    // A stray changed event without the capability never triggers tasks.list.
    act(() => {
      view.result.current.ingestGatewayEvent({
        type: "event",
        event: "tasks",
        payload: { kind: "changed" },
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(call.mock.calls.some((entry) => entry[0] === "tasks.list")).toBe(
      false,
    );

    // The standalone safety net stays exactly 4s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600);
    });
    expect(listSharedTaskRecords).toHaveBeenCalled();
  });

  it("keeps the shared task store path and never calls tasks mutations", async () => {
    const { view, call, schedulePatch } = renderController({
      supportsTasks: false,
    });
    await flushAsync();
    await waitFor(() => {
      expect(view.result.current.loading).toBe(false);
    });

    expect(listSharedTaskRecords).toHaveBeenCalled();

    await act(async () => {
      await view.result.current.createManualCard({ title: "Ship it" });
    });

    expect(upsertSharedTaskRecord).toHaveBeenCalled();
    expect(
      call.mock.calls.some((entry) => entry[0] === "tasks.create"),
    ).toBe(false);
    await waitFor(() => {
      expect(
        schedulePatch.mock.calls.some((entry) =>
          Object.prototype.hasOwnProperty.call(entry[0] ?? {}, "taskBoard"),
        ),
      ).toBe(true);
    });
  });
});
