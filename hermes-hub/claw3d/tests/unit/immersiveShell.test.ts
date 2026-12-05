import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ImmersiveShell } from "@/features/office/components/ImmersiveShell";

describe("ImmersiveShell", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a labelled dialog takeover around its content", () => {
    render(
      createElement(
        ImmersiveShell,
        { label: "Kanban Board", onClose: vi.fn() },
        createElement("div", null, "board content"),
      ),
    );

    const dialog = screen.getByRole("dialog", { name: "Kanban Board" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("board content")).toBeInTheDocument();
  });

  it("closes on Escape and stops the event from propagating further", () => {
    const onClose = vi.fn();
    const windowListener = vi.fn();
    window.addEventListener("keydown", windowListener);
    render(
      createElement(
        ImmersiveShell,
        { label: "Kanban Board", onClose },
        "content",
      ),
    );

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(windowListener).not.toHaveBeenCalled();

    window.removeEventListener("keydown", windowListener);
  });

  it("renders a close button with a derived label that calls onClose", () => {
    const onClose = vi.fn();
    render(
      createElement(
        ImmersiveShell,
        { label: "Standup Board", onClose },
        "content",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Close Standup Board" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on backdrop clicks but not on content clicks", () => {
    const onClose = vi.fn();
    render(
      createElement(
        ImmersiveShell,
        { label: "Kanban Board", onClose },
        createElement("div", null, "inner"),
      ),
    );

    fireEvent.click(screen.getByText("inner"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("dialog", { name: "Kanban Board" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("contains focus within the shell while open", () => {
    render(
      createElement(
        ImmersiveShell,
        { label: "Kanban Board", onClose: vi.fn() },
        "content",
      ),
    );

    const dialog = screen.getByRole("dialog", { name: "Kanban Board" });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("renders title and badge slots", () => {
    render(
      createElement(
        ImmersiveShell,
        {
          label: "Messaging Booth",
          title: createElement("span", null, "Booth Title"),
          badge: createElement("span", null, "Demo"),
        },
        "content",
      ),
    );

    expect(screen.getByText("Booth Title")).toBeInTheDocument();
    expect(screen.getByText("Demo")).toBeInTheDocument();
  });

  it("omits close chrome, Escape handling, and aria-modal without onClose", () => {
    render(
      createElement(ImmersiveShell, { label: "Treasury ATM" }, "content"),
    );

    const dialog = screen.getByRole("dialog", { name: "Treasury ATM" });
    expect(dialog).not.toHaveAttribute("aria-modal");
    expect(screen.queryByRole("button")).toBeNull();
    expect(() =>
      fireEvent.keyDown(document.body, { key: "Escape" }),
    ).not.toThrow();
  });
});
