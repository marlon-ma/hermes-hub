// Pure configuration parsing for the personal Composio integration platform.
// This module holds no secrets of its own and imports nothing server-only so
// the Node test runner can exercise it directly (repo pattern: testable core,
// server-only wrapper). Application code must import from ./config, which
// carries the `server-only` guard — never from this file.

export type PersonalComposioConfig =
  | { enabled: false }
  | {
      enabled: true;
      apiKey: string;
      idSalt: string;
      callbackOrigin: string;
      baseUrl: string;
    };

const MIN_SALT_LENGTH = 32;
const DEFAULT_BASE_URL = "https://backend.composio.dev";

function fail(reason: string): never {
  throw new Error(
    `Personal Composio configuration invalid while HERMES_COMPOSIO_ENABLED=true: ${reason}`,
  );
}

/**
 * A callback origin must be exactly an origin (no path, query, or hash) and
 * must be https://, except for local development on http://localhost or
 * http://127.0.0.1.
 */
function parseCallbackOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const isHttps = url.protocol === "https:";
  const isLocalHttp =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (!isHttps && !isLocalHttp) return null;
  if (url.username || url.password) return null;
  // Reject anything beyond a bare origin ("https://x.test/path" etc.).
  const withoutTrailingSlash = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (url.origin !== withoutTrailingSlash) return null;
  return url.origin;
}

/**
 * Reads the personal Composio configuration from the given environment.
 *
 * Deliberately reads ONLY the exact server-side variable names below — never
 * any NEXT_PUBLIC_* variable — and fails closed: when the feature flag is on,
 * any missing or malformed value throws instead of degrading.
 */
export function getPersonalComposioConfig(
  env: NodeJS.ProcessEnv = process.env,
): PersonalComposioConfig {
  const enabled = env.HERMES_COMPOSIO_ENABLED === "true";
  if (!enabled) {
    // Disabled short-circuits: no other variable is read or validated.
    return { enabled: false };
  }

  const apiKey = env.COMPOSIO_PERSONAL_API_KEY?.trim() ?? "";
  if (apiKey.length === 0) {
    fail("COMPOSIO_PERSONAL_API_KEY is missing or empty");
  }

  const idSalt = env.COMPOSIO_PERSONAL_ID_SALT ?? "";
  if (idSalt.trim().length === 0) {
    fail("COMPOSIO_PERSONAL_ID_SALT is missing or empty");
  }
  if (idSalt.length < MIN_SALT_LENGTH) {
    fail(
      `COMPOSIO_PERSONAL_ID_SALT must be at least ${MIN_SALT_LENGTH} characters`,
    );
  }

  const rawOrigin = env.COMPOSIO_PERSONAL_CALLBACK_ORIGIN?.trim() ?? "";
  if (rawOrigin.length === 0) {
    fail("COMPOSIO_PERSONAL_CALLBACK_ORIGIN is missing or empty");
  }
  const callbackOrigin = parseCallbackOrigin(rawOrigin);
  if (callbackOrigin === null) {
    fail(
      "COMPOSIO_PERSONAL_CALLBACK_ORIGIN must be a bare https:// origin (or http://localhost for development)",
    );
  }

  const baseUrl = env.COMPOSIO_BASE_URL?.trim() || DEFAULT_BASE_URL;

  return { enabled: true, apiKey, idSalt, callbackOrigin, baseUrl };
}
