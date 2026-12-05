import "server-only";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { resolveAuthorizedRuntime } from "@/lib/hermes/runtime-target";
import type { RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";

const PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export class ConnectionBrokerError extends Error {
  constructor(message: string, public readonly status = 502, public readonly code = "broker_unavailable") {
    super(message);
    this.name = "ConnectionBrokerError";
  }
}

export async function runPrivateConnection(input: {
  identity: DashboardIdentity;
  kind: "personal" | "company";
  operation: string;
  provider: string;
  request?: Record<string, unknown>;
  workspaceMode: RuntimeWorkspaceMode;
}): Promise<Record<string, unknown>> {
  const url = process.env.HERMES_CONNECTION_BROKER_URL;
  const token = process.env.HERMES_CONNECTION_BROKER_TOKEN;
  if (!url || !token || token.length < 32) {
    throw new ConnectionBrokerError("Private connection control is not configured.", 503);
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
    throw new ConnectionBrokerError("Private connection control must use loopback.", 503);
  }
  const { runtimeId } = await resolveAuthorizedRuntime(input.identity, input.workspaceMode);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.HERMES_CONNECTION_BROKER_TIMEOUT_MS || 110000));
  try {
    const response = await fetch(url, {
      body: JSON.stringify({
        kind: input.kind,
        operation: input.operation,
        provider: input.provider,
        request: input.request ?? {},
        runtime_id: runtimeId,
      }),
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: "POST",
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof payload.error === "string" ? payload.error : "connection_operation_failed";
      throw new ConnectionBrokerError("The private runtime could not complete this connection request.", response.status, code);
    }
    const result = payload.result;
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new ConnectionBrokerError("The private runtime returned an invalid response.");
    }
    return result as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ConnectionBrokerError) throw error;
    throw new ConnectionBrokerError(error instanceof Error && error.name === "AbortError"
      ? "The private runtime timed out."
      : "The private runtime is unavailable.");
  } finally {
    clearTimeout(timeout);
  }
}

/** Authenticated Hub-to-runtime lifecycle command, bound to one installation. */
export async function runPrivateLifecycleControl(input: {
  identity: DashboardIdentity;
  action: "pause" | "resume" | "archive" | "delete";
  installationId: string;
  installationRuntimeId: string;
  profile: string;
}): Promise<Record<string, unknown>> {
  const url = process.env.HERMES_CONNECTION_BROKER_URL;
  const token = process.env.HERMES_CONNECTION_BROKER_TOKEN;
  if (!url || !token || token.length < 32) throw new ConnectionBrokerError("Private runtime control is not configured.", 503);
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
    throw new ConnectionBrokerError("Private runtime control must use loopback.", 503);
  }
  if (!PROFILE.test(input.profile)) throw new ConnectionBrokerError("This Agent has an invalid runtime profile.", 403, "invalid_profile");
  const { runtimeId } = await resolveAuthorizedRuntime(input.identity, "personal");
  if (runtimeId !== input.installationRuntimeId) {
    throw new ConnectionBrokerError("This Agent is not installed in your Personal runtime.", 403, "runtime_not_allowed");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.HERMES_CONNECTION_BROKER_TIMEOUT_MS || 110000));
  try {
    const response = await fetch(new URL("/v1/runtime-control", url), {
      body: JSON.stringify({ action: input.action, installation_id: input.installationId, profile: input.profile, runtime_id: runtimeId }),
      cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: "POST",
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      const code = typeof payload.error === "string" ? payload.error : "runtime_control_failed";
      throw new ConnectionBrokerError("The private runtime could not update this Agent.", response.status, code);
    }
    const result = payload.result;
    const expectedStatus = input.action === "archive" ? "archived" : input.action === "delete" ? "deleted" : `${input.action}d`;
    const mustBlockScheduledWork = input.action !== "resume";
    if (!result || typeof result !== "object" || Array.isArray(result)
      || (result as Record<string, unknown>).status !== expectedStatus
      || (result as Record<string, unknown>).scheduled_work_blocked !== mustBlockScheduledWork) {
      throw new ConnectionBrokerError("The private runtime returned an invalid lifecycle response.");
    }
    return result as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ConnectionBrokerError) throw error;
    throw new ConnectionBrokerError(error instanceof Error && error.name === "AbortError" ? "The private runtime timed out." : "The private runtime is unavailable.");
  } finally {
    clearTimeout(timeout);
  }
}
