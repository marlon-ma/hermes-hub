// Runtime skill inventory in the office marketplace (hub gateways).
//
// A gateway that advertises the "skills" capability in its hello frame (the
// hub office adapter under OFFICE_UNIFIED=1) serves the runtime's real
// installed-skill inventory through skills.status. The marketplace must then
// list that inventory as-is ("Installed on this runtime") and hide the
// packaged-install and gateway-toggle actions, which cannot work against a
// hub runtime.
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";

import type { AgentState } from "@/features/agents/state/store";
import { SkillsMarketplacePanel } from "@/features/office/components/panels/SkillsMarketplacePanel";
import {
  useOfficeSkillsMarketplace,
  type OfficeSkillsMarketplaceController,
} from "@/features/office/hooks/useOfficeSkillsMarketplace";
import type { GatewayClient } from "@/lib/gateway/GatewayClient";
import { listPackagedSkills } from "@/lib/skills/catalog";
import {
  supportsGatewaySkillsInventory,
  type SkillStatusEntry,
  type SkillStatusReport,
} from "@/lib/skills/types";

const statusEntry = (overrides: Partial<SkillStatusEntry> = {}): SkillStatusEntry => ({
  name: "composio",
  description: "Connected-app actions.",
  source: "hub",
  bundled: false,
  filePath: "",
  baseDir: "",
  skillKey: "composio",
  always: false,
  disabled: false,
  blockedByAllowlist: false,
  eligible: true,
  requirements: { bins: [], anyBins: [], env: [], config: [], os: [] },
  missing: { bins: [], anyBins: [], env: [], config: [], os: [] },
  configChecks: [],
  install: [],
  ...overrides,
});

const report = (skills: SkillStatusEntry[]): SkillStatusReport => ({
  workspaceDir: "",
  managedSkillsDir: "",
  skills,
});

const fakeClient = (caps: string[] | undefined, skills: SkillStatusEntry[]): GatewayClient =>
  ({
    getLastHello: () =>
      caps === undefined ? null : { type: "hello-ok", protocol: 3, features: { caps } },
    call: vi.fn(async (method: string) => {
      if (method === "skills.status") return report(skills);
      if (method === "config.get") return { config: {} };
      return {};
    }),
  }) as unknown as GatewayClient;

const agent = (agentId: string): AgentState =>
  ({ agentId, name: agentId }) as unknown as AgentState;

const controller = (
  overrides: Partial<OfficeSkillsMarketplaceController> = {},
): OfficeSkillsMarketplaceController =>
  ({
    agents: [],
    selectedAgent: null,
    selectedAgentId: "agent-1",
    setSelectedAgentId: vi.fn(),
    runtimeInventoryMode: false,
    skillsReport: null,
    marketplaceSkills: [],
    packagedSkillsByKey: new Map(listPackagedSkills().map((skill) => [skill.skillKey, skill])),
    skillsAllowlist: undefined,
    loading: false,
    error: null,
    busySkillKey: null,
    message: null,
    refresh: vi.fn(),
    handleSetSkillEnabled: vi.fn(),
    handleInstallSkill: vi.fn(),
    handleInstallPackagedSkill: vi.fn(),
    handleInstallPackagedSkillAndEnable: vi.fn(),
    handleSetSkillGlobalEnabled: vi.fn(),
    handleRemoveSkill: vi.fn(),
    ...overrides,
  }) as OfficeSkillsMarketplaceController;

const renderPanel = (marketplace: OfficeSkillsMarketplaceController) =>
  render(
    createElement(SkillsMarketplacePanel, {
      marketplace,
      onSelectAgent: vi.fn(),
      onOpenAgentSettings: vi.fn(),
    }),
  );

afterEach(() => {
  cleanup();
});

describe("supportsGatewaySkillsInventory", () => {
  it("is true only when the hello advertises the skills capability", () => {
    expect(supportsGatewaySkillsInventory(fakeClient(["tasks", "skills"], []))).toBe(true);
    expect(supportsGatewaySkillsInventory(fakeClient(["tasks"], []))).toBe(false);
    expect(supportsGatewaySkillsInventory(fakeClient(undefined, []))).toBe(false);
    expect(supportsGatewaySkillsInventory({} as GatewayClient)).toBe(false);
  });
});

describe("useOfficeSkillsMarketplace runtime inventory mode", () => {
  it("drops the packaged additions when the gateway advertises skills", async () => {
    // Stable references: the hook's load effect keys on the client identity,
    // so a fresh client per render would loop it.
    const client = fakeClient(["skills"], [statusEntry()]);
    const agents = [agent("agent-1")];
    const { result } = renderHook(() =>
      useOfficeSkillsMarketplace({
        client,
        status: "connected",
        agents,
        preferredAgentId: "agent-1",
      }),
    );
    expect(result.current.runtimeInventoryMode).toBe(true);
    await waitFor(() => {
      expect(result.current.skillsReport).not.toBeNull();
    });
    expect(result.current.marketplaceSkills.map((skill) => skill.skillKey)).toEqual(["composio"]);
  });

  it("keeps the packaged additions for gateways without the capability", async () => {
    const client = fakeClient([], [statusEntry()]);
    const agents = [agent("agent-1")];
    const { result } = renderHook(() =>
      useOfficeSkillsMarketplace({
        client,
        status: "connected",
        agents,
        preferredAgentId: "agent-1",
      }),
    );
    expect(result.current.runtimeInventoryMode).toBe(false);
    await waitFor(() => {
      expect(result.current.skillsReport).not.toBeNull();
    });
    const keys = result.current.marketplaceSkills.map((skill) => skill.skillKey);
    expect(keys).toContain("composio");
    expect(keys).toContain("task-manager");
  });
});

describe("SkillsMarketplacePanel runtime inventory mode", () => {
  const runtimeSkills = [
    statusEntry({ name: "task-manager", skillKey: "task-manager", source: "local" }),
    statusEntry({
      name: "kanban",
      skillKey: "kanban",
      description: "",
      source: "builtin",
      bundled: true,
      disabled: true,
    }),
  ];

  it("lists the runtime inventory and hides packaged installs and gateway toggles", () => {
    renderPanel(
      controller({
        runtimeInventoryMode: true,
        skillsReport: report(runtimeSkills),
        marketplaceSkills: runtimeSkills,
      }),
    );
    expect(screen.getByText("Installed on this runtime")).toBeTruthy();
    expect(screen.getAllByText("task-manager").length).toBeGreaterThan(0);
    expect(screen.getAllByText("kanban").length).toBeGreaterThan(0);
    expect(screen.getByText("Enabled")).toBeTruthy();
    expect(screen.getByText("Disabled")).toBeTruthy();
    // The full catalog view still renders, without the local-gateway actions.
    fireEvent.click(screen.getByText(/^All \(/));
    expect(screen.queryByText("Install skill")).toBeNull();
    expect(screen.queryByText("Enable gateway")).toBeNull();
    expect(screen.queryByText(/Packaged skill installs target/)).toBeNull();
  });

  it("keeps the packaged install flow for local gateways", () => {
    const marketplace = controller({
      marketplaceSkills: [
        statusEntry({ name: "task-manager", skillKey: "task-manager", source: "" }),
      ],
    });
    renderPanel(marketplace);
    expect(screen.queryByText("Installed on this runtime")).toBeNull();
    expect(screen.getByText(/Packaged skill installs target/)).toBeTruthy();
    const install = screen.getAllByText("Install skill");
    expect(install.length).toBeGreaterThan(0);
    fireEvent.click(install[0]);
    expect(marketplace.handleInstallPackagedSkill).toHaveBeenCalledWith("task-manager");
  });
});
