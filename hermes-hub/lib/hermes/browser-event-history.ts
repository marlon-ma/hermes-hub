export type EventHistoryQuery = { after: string; latest: boolean };
export type BrowserHistoryEvent = { id: string; event_type: string; created_at: string; control_action?: string };
const MAX_ID = 9223372036854775807n;
const CONTROL_ACTIONS = new Set(['pause', 'resume', 'takeover', 'cancel']);

function cursor(value: unknown): string {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error('Unsafe event cursor');
  const text = String(value ?? '');
  if (!/^\d{1,19}$/.test(text) || BigInt(text) > MAX_ID) throw new Error('Invalid event cursor');
  return BigInt(text).toString();
}

export function parseEventHistoryQuery(url: URL): EventHistoryQuery {
  return { after: cursor(url.searchParams.get('after') ?? '0'), latest: url.searchParams.get('latest') === '1' };
}

/** Only immutable IDs, event kinds/times and the fixed owner-control enum leave
 * this endpoint. No summaries, domains, screenshot bytes or arbitrary metadata. */
export function eventHistoryPage(rows: Record<string, unknown>[], query: EventHistoryQuery) {
  const parsed: BrowserHistoryEvent[] = rows.map(row => {
    const id = cursor(row.id);
    if (typeof row.event_type !== 'string' || !/^[a-z_]{1,60}$/.test(row.event_type)
      || typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at))) {
      throw new Error('Invalid browser event');
    }
    const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? row.metadata as Record<string, unknown> : {};
    const action = metadata.source === 'owner_control_rpc' && typeof metadata.action === 'string' && CONTROL_ACTIONS.has(metadata.action)
      ? metadata.action : undefined;
    return { id, event_type: row.event_type, created_at: row.created_at, ...(action ? { control_action: action } : {}) };
  });
  if (query.latest) return { events: [], nextCursor: parsed[0]?.id ?? '0', hasMore: false };
  const events = parsed.slice(0, 200);
  if (events.some((event, index) => BigInt(event.id) <= BigInt(index ? events[index - 1].id : query.after))) {
    throw new Error('Browser event history is not monotonic');
  }
  return { events, nextCursor: events.at(-1)?.id ?? query.after, hasMore: parsed.length > 200 };
}
