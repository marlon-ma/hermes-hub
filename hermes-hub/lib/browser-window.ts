export type BrowserWindowRect = { x: number; y: number; width: number; height: number };
export type BrowserWindowViewport = { width: number; height: number };
export type BrowserWindowCorner = "nw" | "ne" | "sw" | "se";
export const BROWSER_WINDOW_STORAGE = "hermes.browser-window.v1";
const GAP = 8;
const bound = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

export function clampBrowserWindow(rect: BrowserWindowRect, viewport: BrowserWindowViewport): BrowserWindowRect {
  const maxWidth = Math.max(1, viewport.width - GAP * 2);
  const maxHeight = Math.max(1, viewport.height - GAP * 2);
  const width = bound(rect.width, Math.min(320, maxWidth), maxWidth);
  const height = bound(rect.height, Math.min(260, maxHeight), maxHeight);
  return { x: bound(rect.x, GAP, Math.max(GAP, viewport.width - width - GAP)),
    y: bound(rect.y, GAP, Math.max(GAP, viewport.height - height - GAP)), width, height };
}

export function defaultBrowserWindow(viewport: BrowserWindowViewport): BrowserWindowRect {
  const width = Math.min(680, viewport.width - 32);
  const height = Math.min(500, viewport.height - 100);
  return clampBrowserWindow({ x: viewport.width - width - 20, y: viewport.height - height - 24, width, height }, viewport);
}

export function readBrowserWindow(value: string | null, viewport: BrowserWindowViewport): BrowserWindowRect {
  try {
    const rect = JSON.parse(value ?? "null");
    if (rect && [rect.x, rect.y, rect.width, rect.height].every(n => typeof n === "number" && Number.isFinite(n))) {
      return clampBrowserWindow(rect, viewport);
    }
  } catch { /* Storage corruption should never prevent opening a preview. */ }
  return defaultBrowserWindow(viewport);
}

export function resizeBrowserWindow(rect: BrowserWindowRect, corner: BrowserWindowCorner, dx: number, dy: number, viewport: BrowserWindowViewport): BrowserWindowRect {
  const minWidth = Math.min(320, viewport.width - GAP * 2);
  const minHeight = Math.min(260, viewport.height - GAP * 2);
  let left = rect.x, right = rect.x + rect.width, top = rect.y, bottom = rect.y + rect.height;
  if (corner.includes("w")) left = bound(left + dx, GAP, right - minWidth);
  else right = bound(right + dx, left + minWidth, viewport.width - GAP);
  if (corner.includes("n")) top = bound(top + dy, GAP, bottom - minHeight);
  else bottom = bound(bottom + dy, top + minHeight, viewport.height - GAP);
  return clampBrowserWindow({ x: left, y: top, width: right - left, height: bottom - top }, viewport);
}
