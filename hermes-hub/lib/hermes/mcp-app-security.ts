import type { McpAppPart } from "./chat-ui-parts.ts";

export const MCP_APP_SANDBOX = "allow-scripts";
export const MCP_APP_MAX_HTML_BYTES = 200_000;
export const MCP_APP_MAX_MESSAGE_BYTES = 64_000;

const METHODS = new Set([
  "ping",
  "tools/call",
  "ui/initialize",
  "ui/message",
  "ui/notifications/initialized",
  "ui/notifications/request-teardown",
  "ui/notifications/size-changed",
  "ui/open-link",
  "ui/request-display-mode",
  "ui/update-model-context",
]);

const CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "connect-src 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "img-src data: blob:",
  "media-src data: blob:",
  "object-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "worker-src 'none'",
].join("; ");

export function validateMcpAppResource(part: McpAppPart): { error?: string; ok: boolean } {
  if (!/^ui:\/\/[A-Za-z0-9]/.test(part.resourceUri) || part.resourceUri.length > 2_048) {
    return { error: "The MCP App resource URI is invalid.", ok: false };
  }
  if (part.html !== undefined && new TextEncoder().encode(part.html).byteLength > MCP_APP_MAX_HTML_BYTES) {
    return { error: "The MCP App HTML is too large.", ok: false };
  }
  return { ok: true };
}

/** The CSP `<meta>` must be parsed before any app-authored byte. Searching the
 *  app HTML for a `<head>` to inject into is bypassable (a leading `<script>`
 *  implicitly opens `<head>` and runs first; a `<!-- <head> -->` comment
 *  swallows the meta), so the host always emits its own document prologue and
 *  lets the parser merge whatever `<html>`/`<head>` the app repeats. */
export function buildMcpAppSrcDoc(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;
  return `<!doctype html><html><head>${meta}</head><body>${html}</body></html>`;
}

export const MCP_APP_METHOD_NOT_ALLOWED = -32601;

export function isAllowedMcpAppMethod(method: unknown): method is string {
  return typeof method === "string" && METHODS.has(method);
}

export function safeMcpAppLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2_048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function clampMcpAppSize(input: { height?: unknown; width?: unknown }): { height: number; width: number } {
  const width = typeof input.width === "number" && Number.isFinite(input.width) ? input.width : 640;
  const height = typeof input.height === "number" && Number.isFinite(input.height) ? input.height : 360;
  return {
    height: Math.round(Math.min(720, Math.max(180, height))),
    width: Math.round(Math.min(1_200, Math.max(280, width))),
  };
}
