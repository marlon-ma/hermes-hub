"use client";

import { CircleDollarSign } from "lucide-react";
import { useEffect, useState } from "react";
import type { ModelUsageMember, ModelUsageSummary } from "@/app/api/usage/model/route";
import { Note, Panel, SectionHeader, Stack, StatTiles } from "@/components/ui";
import styles from "./manage-workspace.module.css";

// Admin org spend rollup for /company-settings: month-to-date totals for
// everything the company pays for through the model gateway, with a
// per-member bar list. Spend only — who it was spent on, never what was said.
// Bring-your-own-key traffic is excluded server-side, and personal runtimes'
// activity details stay with their owners; only company-paid spend appears.
//
// Bars are a single-hue magnitude read (accent), thin marks, rounded
// data-end, value at the tip — per the dataviz mark specs. One measure, one
// hue: no categorical palette needed here.

function money(value: number | null, approximate: boolean): string {
  if (value === null) return "—";
  return `${approximate ? "~" : ""}$${value.toFixed(2)}`;
}

function memberLabel(member: ModelUsageMember): string {
  if (member.memberId === null) return "Shared Saad (company)";
  return member.email ?? `Member ${member.memberId.slice(0, 8)}`;
}

export function OrgUsageRollup() {
  const [summary, setSummary] = useState<ModelUsageSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      try {
        const response = await fetch("/api/usage/model?scope=company&members=1", {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        });
        if (!response.ok) throw new Error(String(response.status));
        const payload = (await response.json()) as ModelUsageSummary;
        if (!cancelled) setSummary(payload);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [attempt]);

  const members = (summary?.members ?? [])
    .slice()
    .sort((a, b) => (b.estCostUsd ?? 0) - (a.estCostUsd ?? 0) || b.requests - a.requests);
  const maxCost = Math.max(0.01, ...members.map((member) => member.estCostUsd ?? 0));

  return (
    <Panel>
      <Stack gap="lg">
      <SectionHeader
        title="Model usage"
        hint={summary ? `Month to date (${summary.month})` : "Month to date"}
        actions={<CircleDollarSign className="faint" size={17} aria-hidden="true" />}
        style={{ margin: 0 }}
      />

      {failed ? (
        <Note tone="attention" role="alert" action={<button className="ui-note-action" onClick={() => { setFailed(false); setAttempt((current) => current + 1); }} type="button">Retry</button>}>
          Usage could not be loaded. No spending totals are available.
        </Note>
      ) : summary === null ? (
        <p className="small faint" role="status" style={{ margin: 0 }}>Loading usage…</p>
      ) : summary.requests === 0 ? (
        <p className="small faint" style={{ margin: 0 }}>
          No usage yet — Saad hasn&#8217;t made any model calls this billing period.
        </p>
      ) : (
        <div style={{ display: "grid", gap: "16px" }}>
          <StatTiles items={[
            { label: "Spend to date", value: money(summary.estCostUsd, summary.approximate), tone: "accent" },
            { label: "Requests", value: summary.requests.toLocaleString() },
            ...(summary.topModel ? [{ label: "Top model", value: <span style={{ fontSize: "var(--text-lg)" }}>{summary.topModel}</span> }] : []),
          ]} />

          {members.length > 0 ? (
            <div style={{ display: "grid", gap: "8px" }}>
              {members.map((member) => (
                <div
                  key={member.memberId ?? "company"}
                  className={styles.barRow}
                  title={`${memberLabel(member)}: ${member.requests.toLocaleString()} requests`}
                >
                  <span>{memberLabel(member)}</span>
                  <span aria-hidden="true" className={styles.barTrack}>
                    <span className={styles.barFill} style={{ width: `${Math.max(2, ((member.estCostUsd ?? 0) / maxCost) * 100)}%` }} />
                  </span>
                  <span className={styles.barValue}>
                    {member.estCostUsd === null
                      ? `${member.requests.toLocaleString()} req`
                      : money(member.estCostUsd, member.approximate)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <p className="small faint" style={{ margin: 0 }}>
            This organization&#8217;s spend of record — the model gateway&#8217;s ledger,
            month to date. Company-paid usage only; personal assistants report usage only
            to their owners.
          </p>
        </div>
      )}
      </Stack>
    </Panel>
  );
}
