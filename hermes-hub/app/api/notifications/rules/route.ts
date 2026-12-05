import { NextResponse, type NextRequest } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  DEFAULT_ENABLED_KINDS,
  isNotificationKind,
  NOTIFICATION_KINDS,
  type NotificationKind,
} from "@/lib/hermes/notification-kinds";
import { getPersonalSlackState } from "@/lib/hermes/personal-slack";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

type RuleRow = {
  event_kind: NotificationKind;
  enabled: boolean;
  quiet_hours_start: number | null;
  quiet_hours_end: number | null;
  timezone: string | null;
};

const HOUR = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 23;
const TIMEZONE = /^[A-Za-z0-9_+/-]{1,64}$/;

/**
 * The Notifications settings card's data: the five kinds merged with any
 * explicit rule rows (a missing row means the documented default), plus
 * whether Slack is even connected — without it the card renders the connect
 * nudge instead of dead toggles.
 */
export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("personal_notification_rules")
      .select("event_kind,enabled,quiet_hours_start,quiet_hours_end,timezone")
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId);
    if (error) throw error;
    const rows = new Map((data ?? []).map((row) => [row.event_kind as string, row as RuleRow]));
    const rules = NOTIFICATION_KINDS.map((kind) => {
      const row = rows.get(kind);
      return {
        eventKind: kind,
        enabled: row ? row.enabled : DEFAULT_ENABLED_KINDS.has(kind),
        isDefault: !row,
        quietHoursEnd: row?.quiet_hours_end ?? null,
        quietHoursStart: row?.quiet_hours_start ?? null,
        timezone: row?.timezone ?? null,
      };
    });
    let slackConnected = false;
    try {
      slackConnected = (await getPersonalSlackState(identity)).connected;
    } catch {
      // The toggles are still meaningful (the bell always works); render them.
    }
    return NextResponse.json(
      { rules, slackConnected },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Notification rules could not be loaded." }, { status: 502 });
  }
}

/**
 * Upsert one kind's toggle, or apply quiet hours across every kind (the
 * settings UI exposes one quiet-hours window, not five). Update-then-insert
 * rather than upsert: the table's column grants allow owners to update only
 * the mutable columns, which a blanket upsert would trip over.
 */
export async function PUT(request: NextRequest) {
  try {
    const identity = await requireDashboardIdentity();
    const body = (await request.json().catch(() => null)) as {
      eventKind?: unknown;
      enabled?: unknown;
      quietHoursStart?: unknown;
      quietHoursEnd?: unknown;
      timezone?: unknown;
    } | null;
    if (!body) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

    const timezone = typeof body.timezone === "string" && TIMEZONE.test(body.timezone)
      ? body.timezone
      : null;

    if (isNotificationKind(body.eventKind)) {
      if (typeof body.enabled !== "boolean") {
        return NextResponse.json({ error: "Invalid toggle." }, { status: 400 });
      }
      await writeRule(identity, body.eventKind, { enabled: body.enabled }, timezone);
      return NextResponse.json({ ok: true });
    }

    // Quiet-hours window for all kinds. Both null clears the window.
    const start = body.quietHoursStart === null ? null : body.quietHoursStart;
    const end = body.quietHoursEnd === null ? null : body.quietHoursEnd;
    const clearing = start === null && end === null;
    if (!clearing && (!HOUR(start) || !HOUR(end))) {
      return NextResponse.json({ error: "Quiet hours must be 0-23." }, { status: 400 });
    }
    for (const kind of NOTIFICATION_KINDS) {
      await writeRule(
        identity,
        kind,
        { quiet_hours_end: end as number | null, quiet_hours_start: start as number | null },
        timezone,
      );
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Notification rules could not be saved." }, { status: 502 });
  }
}

async function writeRule(
  identity: { organizationId: string; userId: string },
  kind: NotificationKind,
  patch: { enabled?: boolean; quiet_hours_start?: number | null; quiet_hours_end?: number | null },
  timezone: string | null,
) {
  const supabase = await createClient();
  const update: Record<string, unknown> = { ...patch, updated_at: new Date().toISOString() };
  if (timezone) update.timezone = timezone;
  const { data, error } = await supabase
    .from("personal_notification_rules")
    .update(update)
    .eq("organization_id", identity.organizationId)
    .eq("user_id", identity.userId)
    .eq("event_kind", kind)
    .select("id");
  if (error) throw error;
  if (data && data.length > 0) return;
  // No row yet — materialise the default, then apply the patch on top.
  const { error: insertError } = await supabase.from("personal_notification_rules").insert({
    enabled: patch.enabled ?? DEFAULT_ENABLED_KINDS.has(kind),
    event_kind: kind,
    organization_id: identity.organizationId,
    quiet_hours_end: patch.quiet_hours_end ?? null,
    quiet_hours_start: patch.quiet_hours_start ?? null,
    timezone,
    user_id: identity.userId,
  });
  // A unique-violation race just means the row now exists; retry the update.
  if (insertError && insertError.code === "23505") {
    const retry = await supabase
      .from("personal_notification_rules")
      .update(update)
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("event_kind", kind);
    if (retry.error) throw retry.error;
    return;
  }
  if (insertError) throw insertError;
}
