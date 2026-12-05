import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Append one audit_events row from a server route.
 *
 * audit_events is system-authored (20260806171114 removed the authenticated
 * INSERT precisely because an audit trail a privileged user can hand-write is
 * not evidence), so rows go through the service-role client — reachable only
 * from server code. Best-effort by contract: an audit write must never fail
 * the user action it describes, so callers `void` this and failures only log.
 */
export async function recordAuditEvent(input: {
  organizationId: string;
  subjectUserId: string | null;
  actorType: "user" | "agent" | "system";
  actorId: string;
  eventType: string;
  objectType: string;
  objectId: string | null;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    const admin = createAdminClient();
    const { error } = await admin.from("audit_events").insert({
      actor_id: input.actorId,
      actor_type: input.actorType,
      event_type: input.eventType,
      metadata: input.metadata ?? {},
      object_id: input.objectId,
      object_type: input.objectType,
      organization_id: input.organizationId,
      subject_user_id: input.subjectUserId,
    });
    if (error) console.error("audit_event_failed", input.eventType, error.message);
  } catch (error) {
    console.error("audit_event_failed", input.eventType, error);
  }
}
