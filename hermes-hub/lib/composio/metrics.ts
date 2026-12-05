// Privacy-preserving, in-process metrics for the personal Composio platform
// (plan Task 14). Counters only — no per-event storage, no user identifiers,
// no account labels, no argument values. Dimensions are limited to a fixed
// event kind, the toolkit slug, a risk class, and an outcome slug; latency
// and payload sizes are recorded ONLY as coarse bands so a metric line can
// never fingerprint a specific user's document or mailbox.
//
// SECURITY PRIME DIRECTIVE enforcement: any dimension value that looks like
// an email address or a UUID (i.e. user A's identity) throws instead of being
// recorded. Free-text labels are rejected by a hard length cap.
//
// State lives on globalThis so every server bundle chunk shares one counter
// set within a process. It intentionally resets on restart/redeploy — this is
// an activity-page overview, not a durable metrics system.

export type ComposioMetricKind =
  | "execute"
  | "search"
  | "connect"
  | "callback"
  | "trigger_event"
  | "approval";

const METRIC_KINDS: ReadonlySet<string> = new Set([
  "execute",
  "search",
  "connect",
  "callback",
  "trigger_event",
  "approval",
]);

export const LATENCY_BANDS = ["<500ms", "<2s", "<5s", ">=5s"] as const;
export type LatencyBand = (typeof LATENCY_BANDS)[number];

export const BYTES_BANDS = ["<1k", "<16k", "<64k", ">=64k"] as const;
export type BytesBand = (typeof BYTES_BANDS)[number];

export interface ComposioMetricEvent {
  kind: ComposioMetricKind;
  /** Toolkit slug, e.g. "github". Never an account label or user id. */
  toolkit: string;
  /** Policy risk class, e.g. "read" | "draft" | "approval". */
  riskClass?: string;
  /** Outcome slug, e.g. "ok" | "refused" | "error" | "timeout" | "rate_limited". */
  outcome: string;
  /** Raw milliseconds; recorded only as a coarse band. */
  latencyMs?: number;
  /** Raw byte count; recorded only as a coarse band, never the exact size. */
  bytesBand?: number;
}

/** Cardinality guard so a bug can never grow unbounded label sets. */
const MAX_DIMENSION_LENGTH = 64;
const MAX_KEYS_PER_MAP = 64;
const OVERFLOW_KEY = "other";

const EMAIL_LIKE = /@/;
const UUID_LIKE =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;

function assertSafeDimension(name: string, value: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Composio metrics: dimension ${name} must be a non-empty string`);
  }
  if (value.length > MAX_DIMENSION_LENGTH) {
    throw new Error(
      `Composio metrics: dimension ${name} exceeds ${MAX_DIMENSION_LENGTH} characters — labels and free text are not metric dimensions`,
    );
  }
  if (EMAIL_LIKE.test(value)) {
    throw new Error(
      `Composio metrics: dimension ${name} looks like an email address — user identifiers are never metric dimensions`,
    );
  }
  if (UUID_LIKE.test(value)) {
    throw new Error(
      `Composio metrics: dimension ${name} looks like a UUID — user/runtime identifiers are never metric dimensions`,
    );
  }
}

export function latencyBandOf(latencyMs: number): LatencyBand {
  if (latencyMs < 500) return "<500ms";
  if (latencyMs < 2000) return "<2s";
  if (latencyMs < 5000) return "<5s";
  return ">=5s";
}

export function bytesBandOf(bytes: number): BytesBand {
  if (bytes < 1024) return "<1k";
  if (bytes < 16 * 1024) return "<16k";
  if (bytes < 64 * 1024) return "<64k";
  return ">=64k";
}

interface MetricsState {
  total: number;
  byKind: Map<string, number>;
  /** toolkit -> outcome -> count */
  byToolkit: Map<string, Map<string, number>>;
  byRiskClass: Map<string, number>;
  latencyBands: Map<LatencyBand, number>;
  bytesBands: Map<BytesBand, number>;
}

function emptyState(): MetricsState {
  return {
    total: 0,
    byKind: new Map(),
    byToolkit: new Map(),
    byRiskClass: new Map(),
    latencyBands: new Map(),
    bytesBands: new Map(),
  };
}

const STATE_KEY = Symbol.for("hermes.composio.metrics");

function state(): MetricsState {
  const holder = globalThis as { [STATE_KEY]?: MetricsState };
  holder[STATE_KEY] ??= emptyState();
  return holder[STATE_KEY];
}

function bump(map: Map<string, number>, rawKey: string): void {
  const key = map.has(rawKey) || map.size < MAX_KEYS_PER_MAP ? rawKey : OVERFLOW_KEY;
  map.set(key, (map.get(key) ?? 0) + 1);
}

/**
 * Records one event as counters. Throws when a dimension value could identify
 * a person (email/UUID shapes, over-long labels) — callers must pass slugs.
 */
export function recordComposioMetric(event: ComposioMetricEvent): void {
  if (!METRIC_KINDS.has(event.kind)) {
    throw new Error(`Composio metrics: unknown kind ${String(event.kind)}`);
  }
  assertSafeDimension("toolkit", event.toolkit);
  assertSafeDimension("outcome", event.outcome);
  if (event.riskClass !== undefined) {
    assertSafeDimension("riskClass", event.riskClass);
  }

  const current = state();
  current.total += 1;
  bump(current.byKind, event.kind);
  let outcomes = current.byToolkit.get(event.toolkit);
  if (!outcomes) {
    const key =
      current.byToolkit.size < MAX_KEYS_PER_MAP ? event.toolkit : OVERFLOW_KEY;
    outcomes = current.byToolkit.get(key) ?? new Map();
    current.byToolkit.set(key, outcomes);
  }
  bump(outcomes, event.outcome);
  if (event.riskClass !== undefined) {
    bump(current.byRiskClass, event.riskClass);
  }
  if (typeof event.latencyMs === "number" && Number.isFinite(event.latencyMs)) {
    const band = latencyBandOf(event.latencyMs);
    current.latencyBands.set(band, (current.latencyBands.get(band) ?? 0) + 1);
  }
  if (typeof event.bytesBand === "number" && Number.isFinite(event.bytesBand)) {
    const band = bytesBandOf(event.bytesBand);
    current.bytesBands.set(band, (current.bytesBands.get(band) ?? 0) + 1);
  }
}

export interface ComposioToolkitMetrics {
  toolkit: string;
  total: number;
  /** outcome slug -> count */
  outcomes: Record<string, number>;
}

export interface ComposioMetricsSnapshot {
  total: number;
  byKind: Record<string, number>;
  toolkits: ComposioToolkitMetrics[];
  riskClasses: Record<string, number>;
  latencyBands: Record<LatencyBand, number>;
  bytesBands: Record<BytesBand, number>;
}

function toRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries(map);
}

/** Plain-object snapshot for the activity page. Contains counters only. */
export function getComposioMetricsSnapshot(): ComposioMetricsSnapshot {
  const current = state();
  const toolkits = [...current.byToolkit.entries()]
    .map(([toolkit, outcomes]) => ({
      toolkit,
      total: [...outcomes.values()].reduce((sum, count) => sum + count, 0),
      outcomes: toRecord(outcomes),
    }))
    .sort((a, b) => b.total - a.total || a.toolkit.localeCompare(b.toolkit));
  const latencyBands = Object.fromEntries(
    LATENCY_BANDS.map((band) => [band, current.latencyBands.get(band) ?? 0]),
  ) as Record<LatencyBand, number>;
  const bytesBands = Object.fromEntries(
    BYTES_BANDS.map((band) => [band, current.bytesBands.get(band) ?? 0]),
  ) as Record<BytesBand, number>;
  return {
    total: current.total,
    byKind: toRecord(current.byKind),
    toolkits,
    riskClasses: toRecord(current.byRiskClass),
    latencyBands,
    bytesBands,
  };
}

/** Test hook — clears every counter. */
export function resetComposioMetrics(): void {
  const holder = globalThis as { [STATE_KEY]?: MetricsState };
  holder[STATE_KEY] = emptyState();
}
