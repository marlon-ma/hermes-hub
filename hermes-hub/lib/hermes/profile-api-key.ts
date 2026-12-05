import { createHash } from "node:crypto";

/**
 * The API key a named profile answers to on a multiplexing gateway. Upstream
 * rejects the default key on a `/p/<profile>/` prefix and reads the profile's
 * own `API_SERVER_KEY` from its `.env`; the runtime worker writes
 * sha256("<runtime key>:<profile>") there (profile_multiplex_sync.py), so the
 * Hub derives it instead of storing another secret. Kept free of `server-only`
 * so node --test can import it; it is only ever called server-side.
 */
export function profileScopedApiKey(runtimeApiKey: string, profile: string): string {
  return createHash("sha256").update(`${runtimeApiKey}:${profile}`, "utf8").digest("hex");
}
