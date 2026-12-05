import { humanizeTool } from "./tool-presentation.ts";

export type RuntimeToolCall = {
  id?: string;
  name: string;
  label?: string;
  startedAt: number;
  serverTs?: number;
  durationMs?: number;
  failed?: boolean;
};

export type RuntimeProgress = {
  calls: RuntimeToolCall[];
  browserActions: Record<string, string>;
  phase: "starting" | "model" | "writing" | "waiting" | "browser" | "stopped";
  phaseStartedAt: number;
  browserLabel?: string;
};

const ACTION_LABELS: Record<string, string> = {
  navigate: "Opening a page", click: "Clicking a control", type: "Filling a field",
  extract: "Reading the page", observe: "Inspecting visible controls", screenshot: "Taking a screenshot",
  select_option: "Choosing an option", press_key: "Pressing a key", upload: "Uploading a file",
  scroll: "Scrolling the page", wait: "Waiting for the page",
};
const PHASE_LABELS: Record<string, string> = {
  queued: "Waiting for the browser action", capacity_wait: "Waiting for browser capacity",
  starting: "Starting the browser", waiting_result: "Waiting for the browser result",
  observation_failed: "Browser observation failed",
};

export function initialRuntimeProgress(now: number): RuntimeProgress {
  return { calls: [], browserActions: {}, phase: "starting", phaseStartedAt: now };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w:.-]{1,200}$/.test(value) ? value : undefined;
}

function domain(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const hostname = new URL(value.includes("://") ? value : `https://${value}`).hostname;
    return /^[a-z0-9.-]{1,253}$/i.test(hostname) ? hostname : undefined;
  } catch { return undefined; }
}

function browserActionLabel(payload: Record<string, unknown>, fallback: string): string {
  const args = record(payload.args);
  const action = typeof payload.action === "string" ? payload.action : args.action;
  const label = typeof action === "string" ? ACTION_LABELS[action] : undefined;
  const host = domain(payload.domain ?? args.domain ?? args.url ?? record(args.args).url);
  return `${label ?? fallback}${host ? ` · ${host}` : ""}`;
}

/** This model stores only labels, correlation ids and timestamps. Never copy
 * tool previews, typed text, URLs with query strings, or arbitrary args into it. */
export function reduceRuntimeProgress(
  state: RuntimeProgress, eventName: string, payload: Record<string, unknown>, now: number,
): RuntimeProgress {
  const callId = identifier(payload.tool_call_id ?? payload.toolCallId ?? payload.call_id);
  const name = typeof payload.tool_name === "string" ? payload.tool_name : typeof payload.tool === "string" ? payload.tool : "a connected tool";
  if (eventName === "tool.started") {
    if (callId && state.calls.some((call) => call.id === callId)) return state;
    return { ...state, calls: [...state.calls, {
      id: callId ?? `legacy-${state.calls.length}`, name,
      label: name.includes("browser") ? browserActionLabel(payload, humanizeTool(name)) : humanizeTool(name),
      startedAt: now, ...(typeof payload.ts === "number" ? { serverTs: payload.ts } : {}),
    }], browserLabel: undefined, phase: "waiting", phaseStartedAt: now };
  }
  if (eventName === "tool.completed" || eventName === "tool.failed") {
    const index = state.calls.findIndex((call) => call.durationMs === undefined && (callId ? call.id === callId : call.name === name));
    if (index < 0) return state;
    const call = state.calls[index];
    const durationMs = typeof payload.ts === "number" && call.serverTs !== undefined
      ? Math.max(0, (payload.ts - call.serverTs) * 1000) : Math.max(0, now - call.startedAt);
    const calls = [...state.calls];
    calls[index] = { ...call, durationMs, failed: eventName === "tool.failed" || undefined };
    return { ...state, calls, browserLabel: undefined, phase: "waiting", phaseStartedAt: now };
  }
  if (eventName === "browser.progress" || (eventName === "tool.progress" && name.includes("browser"))) {
    const phase = typeof payload.phase === "string" ? payload.phase : "";
    if (!(phase in PHASE_LABELS) && !["executing", "completed", "failed"].includes(phase)) return state;
    const actionId = identifier(payload.browser_action_id ?? payload.action_id);
    const browserActions = actionId ? { ...state.browserActions, [actionId]: phase } : state.browserActions;
    if (["completed", "failed", "observation_failed"].includes(phase) && state.calls.some((call) => call.durationMs === undefined)) {
      return { ...state, browserActions, browserLabel: undefined };
    }
    return { ...state, browserActions, phase: "browser", phaseStartedAt: now,
      browserLabel: PHASE_LABELS[phase] ?? browserActionLabel(payload, phase === "completed" ? "Browser action completed" : phase === "failed" ? "Browser action failed" : "Operating the browser"),
    };
  }
  const phase = eventName === "model.started" ? "model"
    : eventName === "assistant.delta" ? "writing"
    : eventName === "model.completed" ? "waiting"
    : eventName === "run.cancelled" ? "stopped" : null;
  if (!phase) return state;
  if (phase === state.phase) return state;
  return { ...state, phase, phaseStartedAt: now, browserLabel: undefined };
}

export function runtimeProgressLabel(state: RuntimeProgress, now: number): string {
  if (state.phase === "stopped") return "Execution stopped";
  if (state.browserLabel) return state.browserLabel;
  const active = state.calls.filter((call) => call.durationMs === undefined);
  if (active.length) return `${active.at(-1)!.label ?? humanizeTool(active.at(-1)!.name)}${active.length > 1 ? ` · ${active.length} tools active` : ""}`;
  if (state.phase === "model") return `Waiting for the model response · ${Math.max(0, Math.floor((now - state.phaseStartedAt) / 1000))}s`;
  if (state.phase === "writing") return "Writing the reply";
  if (state.phase === "starting") return "Starting the agent";
  const recent = state.calls.at(-1);
  return `Waiting for the next response${recent ? ` · ${recent.failed ? "Failed" : "Finished"}: ${recent.label ?? humanizeTool(recent.name)}` : ""}`;
}
