import { describe, expect, it } from "vitest";
import { officeChatPolicy } from "@/lib/runtime/officeChatPolicy";
import type { RuntimeCapability } from "@/lib/runtime/types";

const policy = (caps: RuntimeCapability[], embedded = false) => officeChatPolicy((capability) => caps.includes(capability), embedded);
describe("Office chat transport policy", () => {
  it("requires explicit attachment support", () => {
    expect(policy(["chat"]).attachmentsEnabled).toBe(false);
    expect(policy(["chat", "chat-attachments"]).attachmentsEnabled).toBe(true);
    expect(policy(["chat-attachments", "text-only-chat"]).attachmentsEnabled).toBe(false);
    expect(policy(["chat-attachments", "hub-agents"]).attachmentsEnabled).toBe(false);
  });
  it("offers Hub navigation only for a same-origin embedded Hub connection", () => {
    expect(policy(["text-only-chat"], true).hubChatAvailable).toBe(false);
    expect(policy(["hub-navigation"]).hubChatAvailable).toBe(false);
    expect(policy(["hub-navigation"], true).hubChatAvailable).toBe(true);
    expect(policy(["hub-agents"], true).hubChatAvailable).toBe(true);
  });
});
