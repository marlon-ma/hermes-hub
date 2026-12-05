import "server-only";

import { runPrivateConnection } from "@/lib/hermes/connection-broker";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  NOTEBOOKS_UNAVAILABLE, parseProfileNotebooks, type ProfileNotebooksResult,
} from "@/lib/hermes/profile-notebooks-payload";

export type { ProfileNotebook, ProfileNotebooksResult } from "@/lib/hermes/profile-notebooks-payload";

/**
 * A profile's notebooks — the markdown files an agent maintains for itself.
 *
 * MEMORY.md is working memory: capped and periodically compressed by the
 * curator, which makes it the wrong home for something an agent is meant to
 * accumulate (a reading library, a running brief). Notebooks are ordinary
 * markdown the agent writes into `notebooks/` inside its own profile; the Hub
 * only reads them, and only ever from the caller's own runtime.
 *
 * Never throws. An unreachable runtime comes back as `{ ok: false }` so the
 * page can say "could not reach" with a retry instead of "nothing here yet".
 */
export async function readProfileNotebooks(
  identity: DashboardIdentity,
  profile: string,
  name?: string,
): Promise<ProfileNotebooksResult> {
  try {
    const result = await runPrivateConnection({
      identity,
      kind: "personal",
      operation: "read",
      provider: "profile_notebooks",
      request: name ? { profile, name } : { profile },
      workspaceMode: "personal",
    });
    return { ok: true, notebooks: parseProfileNotebooks(result) };
  } catch {
    return { ok: false, reason: NOTEBOOKS_UNAVAILABLE };
  }
}
