import "server-only";

import { runPrivateConnection } from "@/lib/hermes/connection-broker";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";

export type ProfileMemory = {
  curator: {
    backup_keep?: number;
    enabled?: boolean;
    interval_hours?: number;
  } | null;
  memoryChars: number;
  memoryCharLimit: number | null;
  memoryContent: string;
  profile: string;
  syncedAt: string | null;
  userChars: number;
  userCharLimit: number | null;
  userContent: string;
};

/**
 * Read one profile's memory files (MEMORY.md / USER.md + config essentials)
 * straight from the owner's private container through the connection broker.
 * Returns null when the runtime is unavailable — the panel degrades to its
 * offline/empty state instead of throwing.
 */
export async function readProfileMemory(
  identity: DashboardIdentity,
  profile: string,
): Promise<ProfileMemory | null> {
  try {
    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "read",
      provider: "profile_memory",
      request: { profile },
      workspaceMode: "personal",
    });
    const payload = (result as { profile_memory?: unknown }).profile_memory;
    if (!payload || typeof payload !== "object") return null;
    const row = payload as Record<string, unknown>;
    const curator =
      row.curator && typeof row.curator === "object"
        ? (row.curator as Record<string, unknown>)
        : null;
    return {
      curator: curator
        ? {
            backup_keep:
              typeof curator.backup_keep === "number" ? curator.backup_keep : undefined,
            enabled: typeof curator.enabled === "boolean" ? curator.enabled : undefined,
            interval_hours:
              typeof curator.interval_hours === "number" ? curator.interval_hours : undefined,
          }
        : null,
      memoryChars: Number(row.memory_chars ?? 0),
      memoryCharLimit: typeof row.memory_char_limit === "number" ? row.memory_char_limit : null,
      memoryContent: String(row.memory_content ?? ""),
      profile: String(row.profile ?? profile),
      syncedAt: typeof row.synced_at === "string" && row.synced_at ? row.synced_at : null,
      userChars: Number(row.user_chars ?? 0),
      userCharLimit: typeof row.user_char_limit === "number" ? row.user_char_limit : null,
      userContent: String(row.user_content ?? ""),
    };
  } catch {
    return null;
  }
}
