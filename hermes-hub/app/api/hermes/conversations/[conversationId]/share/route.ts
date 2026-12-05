import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { previewConversationMessages } from "@/lib/hermes/preview-fixtures";
import { redactMessages } from "@/lib/hermes/redaction";
import {
  getRuntimeConversationMessages,
  HermesRuntimeError,
} from "@/lib/hermes/runtime-client";
import {
  resolveAuthorizedRuntimeTarget,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Sharing is a COPY, never a widened access path. The owner's own credentials
// read the conversation out of their runtime here; recipients then read
// Postgres and never learn a container exists.
//
// This cannot be a live view: a runtime container authenticates with one
// api_key covering the whole container, so any credential that let a recipient
// read one session would let them read every session. See docs/shared-projects.md.

function parseWorkspace(value: unknown) {
  return value === "company" || value === "personal" ? value : null;
}

/** Powers the share dialog: what is already shared, and what a redaction scan
 *  finds in this transcript. Read-only — nothing is shared by asking. */
export async function GET(
  request: Request,
  context: { params: Promise<{ conversationId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { conversationId } = await context.params;
    if (!CONVERSATION_ID.test(conversationId)) {
      return NextResponse.json({ error: "Invalid conversation ID." }, { status: 400 });
    }
    const workspaceMode = parseWorkspace(new URL(request.url).searchParams.get("workspace"));
    if (!workspaceMode) {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }

    // The runtime bridge is loopback on the deploy host, so preview reads
    // fixtures. Everything downstream — the scan, the warning, the choice — is
    // the same code path a real share takes.
    const messages = previewMode
      ? previewConversationMessages(conversationId)
      : await getRuntimeConversationMessages({
          conversationId,
          identity,
          target: await resolveAuthorizedRuntimeTarget(identity, workspaceMode),
          workspaceMode,
        });
    const scan = redactMessages(messages);

    if (previewMode) {
      return NextResponse.json({
        messageCount: messages.length,
        project: null,
        scan: { detected: scan.detected, positions: scan.positions },
      }, { headers: { "Cache-Control": "private, no-store" } });
    }

    const supabase = await createClient();
    const { data: project } = await supabase
      .from("shared_projects")
      .select("id,title,message_count,created_at,shared_project_grants(id,grantee_label,grantee_type,revoked_at,viewed_at)")
      .eq("source_conversation_id", conversationId)
      .maybeSingle();

    return NextResponse.json({
      messageCount: messages.length,
      project: project ?? null,
      scan: { detected: scan.detected, positions: scan.positions },
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error, "Saad could not read this conversation.");
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ conversationId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { conversationId } = await context.params;
    if (!CONVERSATION_ID.test(conversationId)) {
      return NextResponse.json({ error: "Invalid conversation ID." }, { status: 400 });
    }

    const body = (await request.json()) as Record<string, unknown>;
    const workspaceMode = parseWorkspace(body.workspaceMode);
    if (!workspaceMode) {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }
    const shareAll = body.shareAll === true;
    const email = typeof body.email === "string" ? body.email.trim() : "";
    if (!shareAll && (!email || email.length > 320)) {
      return NextResponse.json({ error: "Enter a Stack work email." }, { status: 400 });
    }
    // The scan warns; the owner decides. Default to redacting, so a caller that
    // forgets the flag errs toward less exposure rather than more.
    const applyRedaction = body.redact !== false;
    const title = typeof body.title === "string" && body.title.trim()
      ? body.title.trim().slice(0, 200)
      : "Conversation";

    const messages = previewMode
      ? previewConversationMessages(conversationId)
      : await getRuntimeConversationMessages({
          conversationId,
          identity,
          target: await resolveAuthorizedRuntimeTarget(identity, workspaceMode),
          workspaceMode,
        });
    if (!messages.length) {
      return NextResponse.json({ error: "There is nothing in this conversation to share." }, { status: 400 });
    }

    const scan = redactMessages(messages);
    const payload = applyRedaction ? scan.messages : messages.map((message) => ({
      content: message.content,
      role: message.role,
    }));

    if (previewMode) {
      // Nothing to write to — preview has no Supabase. Report what a real share
      // would have done so the dialog's success path stays reviewable.
      return NextResponse.json({
        messageCount: payload.length,
        preview: true,
        projectId: "aaaaaaaa-0000-4000-8000-000000000001",
        redactionApplied: applyRedaction && scan.detected > 0,
        sensitiveDetected: scan.detected,
      });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.rpc("share_project", {
      target_conversation_id: conversationId,
      target_email: email,
      target_messages: payload,
      target_organization_id: identity.organizationId,
      target_redaction_applied: applyRedaction && scan.detected > 0,
      target_redaction_summary: {
        automatic_replacements: scan.detected,
        message_positions: scan.positions,
      },
      target_sensitive_detected: scan.detected > 0,
      target_share_all: shareAll,
      target_title: title,
      target_workspace_mode: workspaceMode,
    });
    if (error || !data) {
      return NextResponse.json(
        { error: error?.message || "This conversation could not be shared." },
        { status: 403 },
      );
    }

    if (!shareAll) {
      // Arrival (phase 2): tell the named recipient over the notification
      // rail (bell + the worker's Slack DM leg). Best-effort — a share whose
      // ping fails is still a share. Deduped on the grant id, so re-sharing
      // the same conversation to the same person does not re-ping them.
      await notifyRecipient(String(data), identity.displayName, title).catch(() => {});
    }

    return NextResponse.json({
      messageCount: payload.length,
      projectId: data,
      redactionApplied: applyRedaction && scan.detected > 0,
      sensitiveDetected: scan.detected,
    });
  } catch (error) {
    return errorResponse(error, "This conversation could not be shared.");
  }
}

/** Revokes one grant, or removes the shared copy entirely. */
export async function DELETE(
  request: Request,
  context: { params: Promise<{ conversationId: string }> },
) {
  try {
    await requireDashboardIdentity();
    const { conversationId } = await context.params;
    if (!CONVERSATION_ID.test(conversationId)) {
      return NextResponse.json({ error: "Invalid conversation ID." }, { status: 400 });
    }
    const body = (await request.json()) as Record<string, unknown>;
    const grantId = typeof body.grantId === "string" ? body.grantId : "";
    const projectId = typeof body.projectId === "string" ? body.projectId : "";

    const supabase = await createClient();
    if (grantId) {
      if (!UUID.test(grantId)) {
        return NextResponse.json({ error: "Invalid share." }, { status: 400 });
      }
      const { error } = await supabase.rpc("revoke_project_share", { target_grant_id: grantId });
      if (error) {
        return NextResponse.json({ error: error.message || "Access could not be removed." }, { status: 403 });
      }
      return NextResponse.json({ revoked: true });
    }

    if (!UUID.test(projectId)) {
      return NextResponse.json({ error: "Invalid share." }, { status: 400 });
    }
    const { error } = await supabase.rpc("delete_shared_project", { target_project_id: projectId });
    if (error) {
      return NextResponse.json({ error: error.message || "The shared copy could not be removed." }, { status: 403 });
    }
    return NextResponse.json({ deleted: true });
  } catch (error) {
    return errorResponse(error, "Sharing could not be updated.");
  }
}

/** Writes the 'project_shared' arrival onto personal_notifications via
 *  service_role (a documented writer path for that table — see migration
 *  20260807141000). The worker's delivery loop turns it into a Slack DM. */
async function notifyRecipient(projectId: string, sharerName: string, title: string) {
  const admin = createAdminClient();
  const { data: grant } = await admin
    .from("shared_project_grants")
    .select("id,grantee_user_id,shared_projects(organization_id)")
    .eq("shared_project_id", projectId)
    .eq("grantee_type", "user")
    .is("revoked_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const organizationId = (grant?.shared_projects as { organization_id?: string } | null)?.organization_id;
  if (!grant?.grantee_user_id || !organizationId) return;
  await admin.from("personal_notifications").insert({
    organization_id: organizationId,
    user_id: grant.grantee_user_id,
    event_kind: "project_shared",
    title: `${sharerName} shared a project with you: "${title}"`.slice(0, 200),
    body: "Open it in Hermes Hub — it lands in your My Saad list.",
    hub_link: `/projects/${projectId}`,
    dedupe_key: `project_shared:${grant.id}`,
  });
}

function errorResponse(error: unknown, fallback: string) {
  if (
    error instanceof DashboardAuthError ||
    error instanceof RuntimeRoutingError ||
    error instanceof HermesRuntimeError
  ) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof SyntaxError) {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  return NextResponse.json({ error: fallback }, { status: 502 });
}
