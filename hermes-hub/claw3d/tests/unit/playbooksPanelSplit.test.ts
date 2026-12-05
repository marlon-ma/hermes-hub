import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentState } from "@/features/agents/state/store";
import {
  PlaybookTemplatesPanel,
  isRuntimePlaybookCreateUnsupported,
} from "@/features/office/components/panels/PlaybookTemplatesPanel";
import { PlaybooksPanel } from "@/features/office/components/panels/PlaybooksPanel";
import { StandupConfigPanel } from "@/features/office/components/panels/StandupConfigPanel";
import type { OfficeStandupController } from "@/features/office/hooks/useOfficeStandupController";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";

const createAgent = (): AgentState => ({
  agentId: "agent-1",
  name: "Agent One",
  sessionKey: "agent:agent-1:studio:test-session",
  status: "idle",
  sessionCreated: true,
  awaitingUserInput: false,
  hasUnseenActivity: false,
  outputLines: [],
  lastResult: null,
  lastDiff: null,
  runId: null,
  runStartedAt: null,
  streamText: null,
  thinkingTrace: null,
  latestOverride: null,
  latestOverrideKind: null,
  lastAssistantMessageAt: null,
  lastActivityAt: null,
  latestPreview: null,
  lastUserMessage: null,
  draft: "",
  sessionSettingsSynced: true,
  historyLoadedAt: null,
  historyFetchLimit: null,
  historyFetchedCount: null,
  historyMaybeTruncated: false,
  toolCallingEnabled: true,
  showThinkingTraces: true,
  model: "openai/gpt-5",
  thinkingLevel: "medium",
  avatarSeed: "seed-1",
  avatarUrl: null,
});

const RUNTIME_501_MESSAGE =
  "cron add has no runtime path: routines are created and removed by the agent " +
  "inside the runtime, and the scheduler exposes no manual-run trigger — only " +
  "enable/disable is supported";

const createClient = (callImpl: (method: string, params: unknown) => Promise<unknown>) =>
  ({ call: vi.fn(callImpl) }) as unknown as GatewayClient;

const createStandupController = (): OfficeStandupController => ({
  config: {
    schedule: {
      enabled: true,
      cronExpr: "0 9 * * 1-5",
      timezone: "UTC",
      speakerSeconds: 8,
      autoOpenBoard: true,
      lastAutoRunAt: null,
    },
    jira: {
      enabled: true,
      baseUrl: "https://company.atlassian.net",
      email: "person@example.com",
      apiToken: "",
      apiTokenConfigured: true,
      projectKey: "OPS",
      jql: "",
    },
    manualByAgentId: {
      "agent-1": {
        jiraAssignee: "person",
        currentTask: "Ship the release",
        blockers: "",
        note: "",
        updatedAt: null,
      },
    },
  },
  meeting: null,
  loading: false,
  saving: false,
  error: null,
  saveConfig: vi.fn(async () => {}),
  updateManualEntry: vi.fn(async () => {}),
  startMeeting: vi.fn(async () => {}),
  reportArrivals: vi.fn(async () => {}),
  openBoardByDefault: true,
  refreshMeeting: vi.fn(async () => {}),
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("isRuntimePlaybookCreateUnsupported", () => {
  it("recognizes the worker's loud 501 for cron add", () => {
    expect(isRuntimePlaybookCreateUnsupported(new Error(RUNTIME_501_MESSAGE))).toBe(true);
    expect(isRuntimePlaybookCreateUnsupported(RUNTIME_501_MESSAGE)).toBe(true);
  });

  it("leaves other failures alone", () => {
    expect(isRuntimePlaybookCreateUnsupported(new Error("Gateway is not connected."))).toBe(false);
    expect(isRuntimePlaybookCreateUnsupported(undefined)).toBe(false);
    expect(isRuntimePlaybookCreateUnsupported({})).toBe(false);
  });
});

describe("PlaybookTemplatesPanel", () => {
  it("shows an honest notice when the runtime rejects cron.add", async () => {
    const client = createClient(async (method) => {
      if (method === "cron.list") return { jobs: [] };
      if (method === "cron.add") throw new Error(RUNTIME_501_MESSAGE);
      return {};
    });

    render(
      createElement(PlaybookTemplatesPanel, {
        client,
        status: "connected",
        cronEnabled: true,
        agents: [createAgent()],
      })
    );

    fireEvent.click(screen.getByText("Daily Morning Briefing"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "agent-1" } });
    fireEvent.click(screen.getByText("Launch playbook"));

    await waitFor(() => {
      expect(
        screen.getByText(/Runtime playbook creation isn't available yet/)
      ).toBeTruthy();
    });
    expect(screen.queryByText(RUNTIME_501_MESSAGE)).toBeNull();
  });

  it("still surfaces unrelated create failures as errors", async () => {
    const client = createClient(async (method) => {
      if (method === "cron.list") return { jobs: [] };
      if (method === "cron.add") throw new Error("Gateway is not connected.");
      return {};
    });

    render(
      createElement(PlaybookTemplatesPanel, {
        client,
        status: "connected",
        cronEnabled: true,
        agents: [createAgent()],
      })
    );

    fireEvent.click(screen.getByText("Daily Morning Briefing"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "agent-1" } });
    fireEvent.click(screen.getByText("Launch playbook"));

    await waitFor(() => {
      expect(screen.getByText("Gateway is not connected.")).toBeTruthy();
    });
    expect(screen.queryByText(/Runtime playbook creation isn't available yet/)).toBeNull();
  });
});

describe("StandupConfigPanel", () => {
  it("renders no Jira credential fields and points at Stack Connections instead", () => {
    render(
      createElement(StandupConfigPanel, {
        agents: [createAgent()],
        standup: createStandupController(),
      })
    );

    expect(screen.queryByText("Jira base URL")).toBeNull();
    expect(screen.queryByText("Jira email")).toBeNull();
    expect(screen.queryByText("Jira API token")).toBeNull();
    expect(screen.queryByText("Jira project key")).toBeNull();
    expect(screen.queryByText("Jira JQL override")).toBeNull();
    expect(screen.queryByText("Enable Jira source.")).toBeNull();

    expect(screen.getByText(/Connect Jira in Stack → Connections/)).toBeTruthy();
    expect(screen.getByText(/\/connections/)).toBeTruthy();
  });

  it("saves the schedule without touching the stored Jira config", async () => {
    const standup = createStandupController();
    render(
      createElement(StandupConfigPanel, {
        agents: [createAgent()],
        standup,
      })
    );

    fireEvent.click(screen.getByText("Save standup settings"));

    await waitFor(() => {
      expect(standup.saveConfig).toHaveBeenCalledTimes(1);
    });
    const patch = vi.mocked(standup.saveConfig).mock.calls[0]?.[0];
    expect(patch).toBeTruthy();
    expect(Object.keys(patch ?? {})).toEqual(["schedule"]);
    expect(patch?.schedule?.cronExpr).toBe("0 9 * * 1-5");
  });

  it("keeps the manual notes board, including the Jira assignee hint", async () => {
    const standup = createStandupController();
    render(
      createElement(StandupConfigPanel, {
        agents: [createAgent()],
        standup,
      })
    );

    expect(screen.getByText("Jira assignee hint")).toBeTruthy();
    fireEvent.click(screen.getByText("Save manual notes"));

    await waitFor(() => {
      expect(standup.updateManualEntry).toHaveBeenCalledWith("agent-1", {
        jiraAssignee: "person",
        currentTask: "Ship the release",
        blockers: "",
        note: "",
      });
    });
  });
});

describe("PlaybooksPanel", () => {
  it("composes the templates panel and the standup panel", async () => {
    const client = createClient(async () => ({ jobs: [] }));
    render(
      createElement(PlaybooksPanel, {
        client,
        status: "connected",
        cronEnabled: true,
        agents: [createAgent()],
        standup: createStandupController(),
      })
    );

    expect(screen.getByText("Playbooks")).toBeTruthy();
    expect(screen.getByText("Automated Standup")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText("No active playbooks yet.")).toBeTruthy();
    });
  });
});
