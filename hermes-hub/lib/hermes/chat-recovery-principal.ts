import "server-only";
import { createHash } from "node:crypto";

/** Opaque browser-storage namespace for one organization membership. It is not
 * an authorization token; server routes still authenticate every request. */
export function chatRecoveryPrincipal(identity: {
  organizationId: string;
  userId: string;
}): string {
  return createHash("sha256")
    .update(`hermes-chat-recovery-v1:${identity.organizationId}:${identity.userId}`)
    .digest("hex");
}
