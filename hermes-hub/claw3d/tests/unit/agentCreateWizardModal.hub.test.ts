import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AgentCreateWizardModal } from "@/features/agents/components/AgentCreateWizardModal";

afterEach(() => {
  cleanup();
});

const renderModal = (props: Partial<Parameters<typeof AgentCreateWizardModal>[0]> = {}) =>
  render(
    createElement(AgentCreateWizardModal, {
      open: true,
      onClose: vi.fn(),
      onCreateAgent: vi.fn(async () => null),
      onFinishWizard: vi.fn(async () => undefined),
      ...props,
    }),
  );

describe("AgentCreateWizardModal (hub-managed)", () => {
  it("replaces the wizard with a hand-off notice when hubManaged", () => {
    renderModal({ hubManaged: true });
    expect(screen.getByText("Runtime agents are managed in Stack")).toBeTruthy();
    expect(screen.queryByText("Create an agent step by step")).toBeNull();
  });

  it("posts the hub navigation and closes on Open Stack → Agents", () => {
    const onClose = vi.fn();
    const onOpenHubAgents = vi.fn();
    renderModal({ hubManaged: true, onClose, onOpenHubAgents });
    fireEvent.click(screen.getByText("Open Stack → Agents"));
    expect(onOpenHubAgents).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith(null);
  });

  it("keeps the full wizard when not hub-managed", () => {
    renderModal();
    expect(screen.getByText("Create an agent step by step")).toBeTruthy();
    expect(screen.queryByText("Runtime agents are managed in Stack")).toBeNull();
  });
});
