import "server-only";
import { lstat, readFile } from "node:fs/promises";
import { cache } from "react";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  parseHermesRuntimeConfig,
  type HermesRuntimeConfig,
} from "@/lib/hermes/runtime-config";
import type { RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";
import { createClient } from "@/lib/supabase/server";

export class RuntimeRoutingError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "RuntimeRoutingError";
  }
}

type TargetFileEntry = {
  api_key?: unknown;
  base_url?: unknown;
  profile?: unknown;
};

async function loadRuntimeTarget(runtimeId: string): Promise<HermesRuntimeConfig> {
  const path = process.env.HERMES_RUNTIME_TARGETS_FILE;
  if (!path) throw new RuntimeRoutingError("Saad runtime routing is not configured.", 503);

  let metadata;
  let raw;
  try {
    [metadata, raw] = await Promise.all([lstat(path), readFile(path, "utf8")]);
  } catch {
    throw new RuntimeRoutingError("Saad runtime routing is unavailable.", 503);
  }
  if (metadata.isSymbolicLink() || !metadata.isFile() || (metadata.mode & 0o077) !== 0) {
    throw new RuntimeRoutingError("Saad runtime routing file must be private (mode 0600).", 503);
  }

  let targets: Record<string, TargetFileEntry>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    targets = parsed as Record<string, TargetFileEntry>;
  } catch {
    throw new RuntimeRoutingError("Saad runtime routing file is invalid.", 503);
  }
  const entry = targets[runtimeId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new RuntimeRoutingError("Your Saad runtime is not connected to this Hub yet.", 503);
  }
  try {
    return parseHermesRuntimeConfig({
      apiKey: entry.api_key,
      baseUrl: entry.base_url,
      profile: entry.profile,
    });
  } catch (error) {
    console.error("runtime_target_invalid", {
      message: error instanceof Error ? error.message : "Invalid target",
      runtimeId,
    });
    throw new RuntimeRoutingError("Your Saad runtime target is invalid.", 503);
  }
}

export async function resolveAuthorizedRuntimeTarget(
  identity: DashboardIdentity,
  workspaceMode: RuntimeWorkspaceMode,
) {
  const resolved = await resolveAuthorizedRuntime(identity, workspaceMode);
  return resolved.target;
}

const AGENT_PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/**
 * The runtime target for talking to one agent directly, as its own profile.
 *
 * Registrar-built agents live in their own Hermes profile
 * (`agent_installations.profile`, populated by `register_runtime_agent_definition`).
 * This resolves the owner's installation, proves the runtime is one the caller
 * can already chat with, and returns the workspace target with the agent's
 * profile swapped in — so `runtimePath()` prefixes `/p/<profile>` and the
 * conversation lands in the agent's own session store, memory, and SOUL.
 *
 * Agents without a profile (legacy skill-only definitions, or rows predating
 * the registrar's profile column) return `profile: null`; callers should fall
 * back to the via-Saad surface for those.
 *
 * cache(): the agent page and its chat-surface loader resolve the same agent
 * repeatedly per request, same rationale as resolveAuthorizedRuntime below.
 */
export const resolveAuthorizedAgentTarget = cache(async (
  identity: DashboardIdentity,
  agentDefinitionId: string,
) => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("agent_installations")
    .select("id,status,profile,runtime_id")
    .eq("agent_definition_id", agentDefinitionId)
    .eq("organization_id", identity.organizationId)
    .eq("owner_user_id", identity.userId)
    .maybeSingle();
  if (error) throw new RuntimeRoutingError("Agent routing is unavailable.", 503);
  if (!data) throw new RuntimeRoutingError("You do not own this Agent.", 403);
  if (data.status === "archived") {
    throw new RuntimeRoutingError("This Agent is archived.", 409);
  }

  const runtimeId = String(data.runtime_id);
  const { data: access, error: accessError } = await supabase
    .from("runtime_workspace_access")
    .select("runtime_id")
    .eq("organization_id", identity.organizationId)
    .eq("runtime_id", runtimeId)
    .eq("enabled", true)
    .maybeSingle();
  if (accessError) throw new RuntimeRoutingError("Saad workspace routing is unavailable.", 503);
  if (!access?.runtime_id) {
    throw new RuntimeRoutingError("You do not have access to this Agent's runtime.", 403);
  }

  const base = await loadRuntimeTarget(runtimeId);
  const profile = typeof data.profile === "string" ? data.profile.trim() : "";
  if (!profile || profile === "default") {
    return { profile: null, runtimeId, target: base };
  }
  if (!AGENT_PROFILE.test(profile)) {
    throw new RuntimeRoutingError("This Agent's profile is invalid.", 503);
  }
  return { profile, runtimeId, target: { ...base, profile } };
});

// cache(): a page and its API-adjacent server components resolve the same
// (identity, workspace) pair repeatedly per request; the access row and the
// routing file don't change mid-request.
export const resolveAuthorizedRuntime = cache(async (
  identity: DashboardIdentity,
  workspaceMode: RuntimeWorkspaceMode,
) => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("runtime_workspace_access")
    .select("runtime_id")
    .eq("organization_id", identity.organizationId)
    .eq("workspace_mode", workspaceMode)
    .eq("enabled", true)
    .maybeSingle();

  if (error) throw new RuntimeRoutingError("Saad workspace routing is unavailable.", 503);
  if (!data?.runtime_id) {
    throw new RuntimeRoutingError("You do not have access to this Saad workspace.", 403);
  }
  const runtimeId = String(data.runtime_id);
  return { runtimeId, target: await loadRuntimeTarget(runtimeId) };
});
