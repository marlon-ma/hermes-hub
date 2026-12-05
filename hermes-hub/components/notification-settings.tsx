"use client";

import { BellRing, Cable, LoaderCircle, MoonStar } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { saveNotificationRule } from "@/lib/hermes/notification-client";
import type { NotificationKind } from "@/lib/hermes/notification-kinds";
import { NOTIFICATION_KIND_COPY, NOTIFICATION_KINDS } from "@/lib/hermes/notification-kinds";
import { Note, Panel, SectionHeader, SelectField, Stack, Tile, TileList } from "@/components/ui";
import styles from "./manage-workspace.module.css";

type Rule = {
  eventKind: NotificationKind;
  enabled: boolean;
  isDefault: boolean;
  quietHoursStart: number | null;
  quietHoursEnd: number | null;
  timezone: string | null;
};

type RulesPayload = { rules: Rule[]; slackConnected: boolean };

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`;
}

/**
 * Settings → Notifications: one toggle per event kind on the unified rail,
 * plus a single quiet-hours window applied across kinds. Self-fetching by
 * contract — settings/page.tsx mounts `<NotificationSettings />` bare.
 *
 * Privacy copy is deliberate: notification bodies are titles and status
 * slugs the mirror already holds — never conversation or run content — and
 * personal notifications are visible only to their owner.
 */
export function NotificationSettings() {
  const [payload, setPayload] = useState<RulesPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const savingRef = useRef(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/notifications/rules", { headers: { Accept: "application/json" } });
        const body = (await response.json()) as RulesPayload & { error?: string };
        if (!response.ok) throw new Error(body.error || "Notification settings are unavailable.");
        if (!cancelled) setPayload(body);
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Notification settings are unavailable.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  async function put(body: Record<string, unknown>, pendingKey: string, apply: (current: RulesPayload) => RulesPayload) {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(pendingKey);
    setError(null);
    try {
      await saveNotificationRule(body);
      setPayload((current) => current && apply(current));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The change could not be saved.");
    } finally {
      setSaving(null);
      savingRef.current = false;
    }
  }

  function toggleKind(kind: NotificationKind, enabled: boolean) {
    void put({ enabled, eventKind: kind }, kind, (current) => ({
      ...current,
      rules: current.rules.map((rule) =>
        rule.eventKind === kind ? { ...rule, enabled, isDefault: false } : rule,
      ),
    }));
  }

  function setQuietHours(start: number | null, end: number | null) {
    void put({ quietHoursEnd: end, quietHoursStart: start }, "quiet-hours", (current) => ({
      ...current,
      rules: current.rules.map((rule) => ({ ...rule, quietHoursEnd: end, quietHoursStart: start })),
    }));
  }

  const quietStart = payload?.rules.find((rule) => rule.quietHoursStart !== null)?.quietHoursStart ?? null;
  const quietEnd = payload?.rules.find((rule) => rule.quietHoursEnd !== null)?.quietHoursEnd ?? null;

  return (
    <Panel>
      <Stack>
        <SectionHeader title="What reaches you" actions={<BellRing size={17} className="faint" aria-hidden />} style={{ margin: 0 }} />
        <p className={styles.sectionCopy} style={{ marginTop: -4 }}>
          Sent as a Slack DM from My Saad. Notification bodies are titles and statuses your
          agent already reports — never conversation content — and only you can see them.
        </p>
        {error ? (
          <Note tone="attention" role="alert" action={!payload ? <button className="ui-note-action" onClick={() => { setError(null); setAttempt((value) => value + 1); }} type="button">Retry</button> : undefined}>
            {error}
          </Note>
        ) : null}
        {!payload && !error ? (
          <p className="small faint" style={{ alignItems: "center", display: "flex", gap: 6, margin: 0 }}>
            <LoaderCircle aria-hidden className="spin" size={14} /> Loading your rules…
          </p>
        ) : null}
        {payload && !payload.slackConnected ? (
          <Note tone="info" icon={<Cable aria-hidden />}>
            <strong>Connect Slack to get nudges from your Saad.</strong>{" "}
            Events still collect in the Hub bell meanwhile. <Link href="/connections">Open Connectors</Link>
          </Note>
        ) : null}
        {payload ? (
          <TileList well>
            {NOTIFICATION_KINDS.map((kind, index) => {
              const rule = payload.rules.find((row) => row.eventKind === kind);
              const enabled = rule?.enabled ?? false;
              return (
                <Tile
                  static
                  as="label"
                  key={kind}
                  index={index}
                  size="sm"
                  style={{ cursor: "pointer" }}
                  title={NOTIFICATION_KIND_COPY[kind]}
                  description={<>{rule?.isDefault ? "Default" : "Your setting"}{saving === kind ? " · saving…" : null}</>}
                  trailing={<input
                    aria-label={`${NOTIFICATION_KIND_COPY[kind]} Slack DM`}
                    checked={enabled}
                    disabled={saving !== null}
                    onChange={(event) => toggleKind(kind, event.target.checked)}
                    style={{ width: 18, height: 18, accentColor: "var(--accent)" }}
                    type="checkbox"
                  />}
                />
              );
            })}
            <Tile
              static
              index={NOTIFICATION_KINDS.length}
              leading={<MoonStar size={16} aria-hidden />}
              title="Quiet hours"
              description={<>Nudges wait until the window ends — nothing is lost.{saving === "quiet-hours" ? " · saving…" : null}</>}
              trailing={<span className={styles.quietHours}>
                <SelectField
                  aria-label="Quiet hours start"
                  disabled={saving !== null}
                  onChange={(event) => {
                    const value = event.target.value === "" ? null : Number(event.target.value);
                    setQuietHours(value, value === null ? null : quietEnd ?? 7);
                  }}
                  size="sm"
                  value={quietStart ?? ""}
                >
                  <option value="">Off</option>
                  {HOURS.map((hour) => (
                    <option key={hour} value={hour}>{hourLabel(hour)}</option>
                  ))}
                </SelectField>
                <span className="small faint">to</span>
                <SelectField
                  aria-label="Quiet hours end"
                  disabled={saving !== null || quietStart === null}
                  onChange={(event) => setQuietHours(quietStart, Number(event.target.value))}
                  size="sm"
                  value={quietEnd ?? ""}
                >
                  {quietStart === null ? <option value="">—</option> : null}
                  {HOURS.map((hour) => (
                    <option key={hour} value={hour}>{hourLabel(hour)}</option>
                  ))}
                </SelectField>
              </span>}
            />
          </TileList>
        ) : null}
      </Stack>
    </Panel>
  );
}
