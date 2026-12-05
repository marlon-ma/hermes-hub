const BATCH_SIZE = 24;

/** Keep a long filtered library bounded while preserving its exact source order. */
export function memoryListWindow<T>(
  entries: readonly T[],
  filters: readonly [query: string, kind: string, showHidden: boolean],
  window: { key: string; count: number },
) {
  const key = JSON.stringify(filters);
  const count = window.key === key ? window.count : BATCH_SIZE;
  return {
    entries: entries.slice(0, count),
    total: entries.length,
    hasMore: count < entries.length,
    next: { key, count: count + BATCH_SIZE },
  };
}
