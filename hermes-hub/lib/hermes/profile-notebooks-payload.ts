/**
 * The pure half of profile notebooks: the wire shape the runtime worker's
 * `profile_notebooks` provider returns, parsed into rows, and the result the
 * page renders from. Kept free of `server-only` so it can be unit-tested; the
 * loader in ./profile-notebooks.ts adds the container call.
 */

export type ProfileNotebook = {
  name: string;
  bytes: number;
  updatedAt: string | null;
  /** Only populated for the notebook that was explicitly requested. */
  content: string;
};

/**
 * "We could not ask" is not "there is nothing": an unreachable runtime must
 * render as a failure with a retry, never as the empty state.
 */
export type ProfileNotebooksResult =
  | { ok: true; notebooks: ProfileNotebook[] }
  | { ok: false; reason: string };

export const NOTEBOOKS_UNAVAILABLE = "Couldn't reach your runtime — try again.";

export function parseProfileNotebooks(result: unknown): ProfileNotebook[] {
  const payload = (result as { profile_notebooks?: unknown } | null)?.profile_notebooks;
  if (!payload || typeof payload !== "object") return [];
  const rows = (payload as { notebooks?: unknown }).notebooks;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const entryName = typeof row.name === "string" ? row.name : null;
    if (!entryName) return [];
    return [{
      name: entryName,
      bytes: typeof row.bytes === "number" ? row.bytes : 0,
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
      content: typeof row.content === "string" ? row.content : "",
    }];
  });
}

/** The notebook to open on arrival: the most recently updated one. */
export function newestNotebook(notebooks: ProfileNotebook[]): ProfileNotebook | null {
  return [...notebooks].sort(
    (left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""),
  )[0] ?? null;
}
