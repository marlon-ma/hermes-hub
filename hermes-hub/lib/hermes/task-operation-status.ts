export type TaskOperationStatus = { id: string; status: string; error?: string | null; created_task_id?: string | null };

/** Each request stays within the API limit. A failed batch never discards
 * completed or failed operations returned by the other batches. */
export async function readTaskOperationStatuses(
  ids: string[],
  { signal, fetcher = fetch }: { signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<{ operations: TaskOperationStatus[]; error: string | null }> {
  const uniqueIds = [...new Set(ids)];
  const batches: string[][] = [];
  for (let index = 0; index < uniqueIds.length; index += 50) batches.push(uniqueIds.slice(index, index + 50));
  const results = await Promise.all(batches.map(async (batch) => {
    try {
      const response = await fetcher(`/api/tasks/ops?${new URLSearchParams({ ids: batch.join(",") })}`, { signal });
      const data = await response.json() as { operations?: TaskOperationStatus[]; error?: string };
      if (!response.ok || !Array.isArray(data.operations)) {
        return { operations: [], error: data.error ?? "Could not check some task actions. Retrying." };
      }
      return { operations: data.operations, error: null };
    } catch {
      return { operations: [], error: "Could not check some task actions. Retrying." };
    }
  }));
  return {
    operations: results.flatMap((result) => result.operations),
    error: results.find((result) => result.error)?.error ?? null,
  };
}
