export type BrowserSessionControl = "pause" | "resume" | "takeover" | "cancel";
export function browserSessionStatusAfter(action: BrowserSessionControl): string {
  return action === "pause" ? "paused" : action === "resume" ? "running" : action === "cancel" ? "cancelled" : action;
}
