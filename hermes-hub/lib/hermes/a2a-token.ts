import { createHash, randomBytes } from "node:crypto";

/** Hub-issued token: `a2a_` + 48 hex; only the sha256 is stored. */
export function mintPeerToken(): { token: string; hash: string; prefix: string } {
  const token = `a2a_${randomBytes(24).toString("hex")}`;
  return { token, hash: hashPeerToken(token), prefix: token.slice(0, 10) };
}

export function hashPeerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function bearerFrom(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** The agent path segment on the runtime's A2A listener: "" for the default
 *  profile (root agent), "/<profile>" for a served named profile. */
export function agentPathFor(profile: string | null): string {
  return profile && profile !== "default" ? `/${profile}` : "";
}

const AGENT_SEGMENT = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED = new Set([".well-known", "health", "metrics"]);

/** Split the public path after /api/a2a/r/<runtimeId>/ into the served-agent
 *  prefix (longest-prefix rule upstream uses, one level deep here) and the
 *  remainder the runtime sees. */
export function splitAgentPath(segments: string[] | undefined): { agentPath: string; subpath: string; profile: string | null } {
  const parts = segments ?? [];
  if (parts.length > 0 && AGENT_SEGMENT.test(parts[0]) && !RESERVED.has(parts[0])) {
    return { agentPath: `/${parts[0]}`, subpath: `/${parts.slice(1).join("/")}`, profile: parts[0] };
  }
  return { agentPath: "", subpath: `/${parts.join("/")}`, profile: null };
}
