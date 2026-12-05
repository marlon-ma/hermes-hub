import "server-only";
import { ChatCommandAbortRegistry } from "@/lib/hermes/chat-command";

// The Hub is a single self-hosted Node service. Keeping live AbortControllers
// here lets an explicit Stop request cancel a detached runtime stream while a
// normal browser disconnect merely detaches its viewer.
export const activeChatCommands = new ChatCommandAbortRegistry();
