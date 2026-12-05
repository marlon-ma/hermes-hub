export const BROWSER_PAGE_SIZE = 20;
export const BROWSER_ACTIVE_STATES = new Set(["queued", "awaiting_approval", "starting", "running", "paused", "takeover"]);
export const BROWSER_VIEW_STATES = new Set(["running", "paused", "takeover"]);

export function browserState(status: string): { label: string; hint: string; tone: "positive" | "attention" | "info" | "neutral" } {
  const states: Record<string, { label: string; hint: string; tone: "positive" | "attention" | "info" | "neutral" }> = {
    running: { label: "Agent has control", hint: "Watch the browser, or take control to sign in or help.", tone: "positive" },
    takeover: { label: "You have control", hint: "Sign in directly in the browser. When ready, return control to your agent.", tone: "info" },
    paused: { label: "Paused", hint: "Browser actions are paused. Resume when you are ready.", tone: "info" },
    queued: { label: "Waiting to start", hint: "Your browser is queued. You can keep chatting while it starts.", tone: "info" },
    starting: { label: "Opening browser", hint: "The preview will become available when the browser is ready.", tone: "info" },
    awaiting_approval: { label: "Needs your approval", hint: "Review the request before the browser can start.", tone: "attention" },
    completed: { label: "Browser finished", hint: "Open the agent chat to see the task result.", tone: "neutral" },
    cancelled: { label: "Browser closed", hint: "Closing a browser is separate from the task result. Check the agent chat for the outcome.", tone: "neutral" },
    failed: { label: "Browser needs attention", hint: "The browser stopped with an error. Your chat and earlier steps are still available.", tone: "attention" },
  };
  return states[status] ?? { label: "Checking browser", hint: "Refresh to get the latest browser state.", tone: "neutral" };
}

export function browserRecovery(message: string) {
  if (/chrome|debug port|local.runner/i.test(message)) return { title: "Your Chrome could not connect", hint: "Check the local browser connection on your computer, then try again. You can also start a cloud browser session.", detail: message };
  if (/domain|allowed|policy|permission/i.test(message)) return { title: "Browser access needs a review", hint: "Check this agent’s allowed websites and permissions in Browser access, then try again.", detail: message };
  if (/expired|auth|sign.in/i.test(message)) return { title: "A new connection may be needed", hint: "Reopen the preview. If the website asks you to sign in, take control and sign in there.", detail: message };
  return { title: "The browser could not finish this step", hint: "Refresh the browser state and try again. If the session has ended, return to the agent chat to start a new attempt.", detail: message };
}

export function normalizeBrowserDomain(input: string): string | null {
  const value = input.trim();
  if (!value || /[\s*]/.test(value)) return null;
  try {
    const url = new URL(value.includes(":") ? value : `https://${value}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !url.hostname.includes(".")) return null;
    return url.hostname;
  } catch { return null; }
}

export function browserPageOffset(value: string | null): number | null {
  if (value === null) return 0;
  if (!/^\d+$/.test(value)) return null;
  const offset = Number(value);
  return Number.isSafeInteger(offset) && offset <= 10000 ? offset : null;
}

export function scopedBrowserSessions<T extends { installationId: string | null }>(sessions: T[], agentId: string | null): T[] {
  return sessions.filter(session => session.installationId === agentId);
}

export function recentActionLabel(count: number): string {
  return count ? `Latest ${count} step${count === 1 ? "" : "s"}` : "No recent steps loaded";
}

export function browserChatHref(agentId: string | null): string {
  return agentId ? `/agents/${encodeURIComponent(agentId)}` : "/home?workspace=personal";
}

export function correlatedBrowserSession<T extends { actions: { id: string }[] }>(sessions: T[], actionIds: string[]): T | undefined {
  const ids = new Set(actionIds);
  return sessions.find(session => session.actions.some(action => ids.has(action.id)));
}
