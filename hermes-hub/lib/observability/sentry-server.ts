/**
 * Minimal server-side Sentry reporter — no SDK, one fetch per event.
 *
 * Why not @sentry/nextjs: the official SDK auto-attaches request data, and the
 * one non-negotiable requirement here is the opposite — the Hub's core promise
 * is that chat/message bodies never reach a third party (they do not even
 * reach Supabase). Instead of configuring a large SDK into silence, this
 * reporter is scrub-by-construction: it NEVER reads request bodies, headers,
 * or cookies, sends only the error class/message/stack plus a route path with
 * the query string removed, and caps every string at 250 chars.
 *
 * Env-gated no-op: without SENTRY_DSN_HUB every function returns immediately.
 * SENTRY_RELEASE is stamped into the hub env by deploy/release.sh.
 */

const MAX_VALUE_LENGTH = 250;
const MAX_FRAMES = 50;

type ParsedDsn = { storeUrl: string; publicKey: string };

function parseDsn(raw: string | undefined): ParsedDsn | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const projectId = url.pathname.replace(/^\/+|\/+$/g, "");
    if (!url.username || !projectId) return null;
    return {
      storeUrl: `${url.protocol}//${url.host}/api/${projectId}/store/`,
      publicKey: url.username,
    };
  } catch {
    return null;
  }
}

function cap(value: unknown): string {
  return String(value ?? "").slice(0, MAX_VALUE_LENGTH);
}

/** Path only — query strings can carry tokens or personal data. */
function scrubPath(path: string | undefined): string {
  if (!path) return "";
  return cap(path.split("?", 1)[0]);
}

type StackFrame = { filename: string; function: string; lineno?: number; colno?: number };

/** V8 stack format: "    at fn (file:line:col)" — no locals, no source context. */
function parseStack(stack: string | undefined): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];
  for (const line of stack.split("\n").slice(1, MAX_FRAMES + 1)) {
    const match = /^\s*at\s+(?:(.+?)\s+\()?(.+?)(?::(\d+))?(?::(\d+))?\)?$/.exec(line);
    if (!match) continue;
    frames.push({
      function: cap(match[1] ?? "<anonymous>"),
      filename: cap(match[2] ?? "<unknown>"),
      lineno: match[3] ? Number(match[3]) : undefined,
      colno: match[4] ? Number(match[4]) : undefined,
    });
  }
  // Sentry wants oldest-first.
  return frames.reverse();
}

export type CaptureContext = {
  /** Route file path (e.g. /app/api/thing/[id]) — never the concrete URL. */
  routePath?: string;
  /** Request path; query string is stripped before sending. */
  requestPath?: string;
  method?: string;
  digest?: string;
  /** Free-form low-cardinality tags (routeType, origin, ...). */
  tags?: Record<string, string | undefined>;
};

export function captureServerException(error: unknown, context: CaptureContext = {}): Promise<void> {
  const dsn = parseDsn(process.env.SENTRY_DSN_HUB);
  if (!dsn) return Promise.resolve();

  const err = error instanceof Error ? error : new Error(String(error));
  const tags: Record<string, string> = {};
  for (const [key, value] of Object.entries(context.tags ?? {})) {
    if (value) tags[cap(key)] = cap(value);
  }
  if (context.routePath) tags.route = cap(context.routePath);
  if (context.method) tags.method = cap(context.method);
  if (context.digest) tags.digest = cap(context.digest);

  const event = {
    event_id: crypto.randomUUID().replaceAll("-", ""),
    timestamp: new Date().toISOString(),
    platform: "node",
    level: "error",
    release: process.env.SENTRY_RELEASE || undefined,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "production",
    server_name: "hermes-hub",
    tags,
    // Deliberately minimal request record: scrubbed path + method only.
    // No headers, no cookies, no body — ever.
    request: context.requestPath
      ? { url: scrubPath(context.requestPath), method: cap(context.method || "") }
      : undefined,
    exception: {
      values: [
        {
          type: cap(err.name || "Error"),
          value: cap(err.message),
          stacktrace: { frames: parseStack(err.stack) },
        },
      ],
    },
  };

  return fetch(dsn.storeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=hermes-hub/1.0, sentry_key=${dsn.publicKey}`,
    },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(3000),
  })
    .then(() => undefined)
    .catch(() => undefined); // observability must never take the app down
}
