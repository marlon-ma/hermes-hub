import "server-only";

export type HermesRuntimeConfig = {
  apiKey: string;
  baseUrl: string;
  profile?: string;
  timeoutMs: number;
};

export function parseHermesRuntimeConfig(input: {
  apiKey: unknown;
  baseUrl: unknown;
  profile?: unknown;
}): HermesRuntimeConfig {
  if (typeof input.apiKey !== "string" || !input.apiKey.trim()) {
    throw new Error("Saad runtime target is missing its API key.");
  }
  if (typeof input.baseUrl !== "string") {
    throw new Error("Saad runtime target is missing its base URL.");
  }

  const url = new URL(input.baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("Saad runtime targets must use an exact 127.0.0.1 address.");
  }
  if (!url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Saad runtime target URL is invalid.");
  }

  const profile = typeof input.profile === "string" && input.profile.trim()
    ? input.profile.trim()
    : undefined;
  if (profile && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profile)) {
    throw new Error("Saad runtime profile contains unsupported characters.");
  }

  // A single chat turn can span many model calls (tool loops); 120s used to
  // abort long turns mid-stream and leave sessions stuck at "waiting for
  // model response". Default to 15 minutes, allow up to 30.
  const timeout = Number(process.env.HERMES_RUNTIME_TIMEOUT_MS || 900_000);
  return {
    apiKey: input.apiKey.trim(),
    baseUrl: url.toString().replace(/\/$/, ""),
    profile,
    timeoutMs: Number.isFinite(timeout) ? Math.max(5_000, Math.min(timeout, 1_800_000)) : 900_000,
  };
}
