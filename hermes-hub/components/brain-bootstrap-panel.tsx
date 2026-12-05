"use client";

import { Check, LoaderCircle, Pickaxe } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import type { CompanyIntegration } from "@/lib/hermes/company-brain-settings";
import { FieldStack, Inline, Note, Panel, SectionHeader, SelectField, Stack, TextAreaField } from "@/components/ui";
import styles from "./manage-workspace.module.css";

type BootstrapJob = {
  id: string;
  status: string;
  errorCode: string | null;
  result: Record<string, unknown>;
  createdAt: string;
  completedAt: string | null;
} | null;

const CAPS = [10, 25, 50] as const;

/** "Bootstrap the Brain": operator panel that delegates corpus mining to the
 *  company runtime. Drafts land in the Learning Inbox tagged Machine-drafted;
 *  a human approves every one before anything can ship in a release. */
export function BrainBootstrapPanel({ integrations }: { integrations: CompanyIntegration[] }) {
  const fieldId = useId();
  const intercom = integrations.find((integration) => integration.provider === "intercom");
  const notion = integrations.find((integration) => integration.provider === "notion");
  const github = integrations.find((integration) => integration.provider === "github");

  const [sources, setSources] = useState<string[]>(["slack"]);
  const [topicHint, setTopicHint] = useState("");
  const [cap, setCap] = useState<number>(25);
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState("");
  const [job, setJob] = useState<BootstrapJob>(null);
  const [drafted, setDrafted] = useState(0);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  const statusRequest = useRef<AbortController | null>(null);
  const startingRef = useRef(false);
  const mounted = useRef(false);

  const loadStatus = useCallback(async (replacePending = false) => {
    if (!mounted.current || (statusRequest.current && !replacePending)) return;
    statusRequest.current?.abort();
    const controller = new AbortController();
    statusRequest.current = controller;
    setChecking(true);
    try {
      const response = await fetch("/api/company-brain/bootstrap", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
      if (!response.ok) throw new Error("Mining status could not be loaded.");
      const payload = (await response.json()) as { job?: BootstrapJob; drafted?: number };
      if (controller.signal.aborted) return;
      setJob(payload.job ?? null);
      setDrafted(payload.drafted ?? 0);
      setStatusError(null);
    } catch {
      if (!controller.signal.aborted) setStatusError("Mining status could not be loaded. Check the status before starting another run.");
    } finally {
      if (statusRequest.current === controller) {
        statusRequest.current = null;
        setChecking(false);
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    // First load deferred a tick (never set state synchronously in an effect).
    const kickoff = window.setTimeout(() => void loadStatus(), 0);
    return () => {
      mounted.current = false;
      window.clearTimeout(kickoff);
      statusRequest.current?.abort();
      statusRequest.current = null;
    };
  }, [loadStatus]);

  // A light poll while the panel is mounted, paused while the tab is hidden.
  useAdaptivePoll(() => void loadStatus(), { activeMs: 10_000, idleMs: 10_000, active: false });

  function toggleSource(name: string, enabled: boolean) {
    setSources((current) =>
      enabled ? [...new Set([...current, name])] : current.filter((source) => source !== name),
    );
  }

  async function start() {
    if (startingRef.current || checking || statusError || running || availableSources.length === 0) return;
    startingRef.current = true;
    setStarting(true);
    setMessage("");
    try {
      const response = await fetch("/api/company-brain/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sources: availableSources, topicHint, maxCandidates: cap }),
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setMessage(payload?.error ?? "Mining could not be started.");
      } else {
        setMessage("Mining delegated to the Company Brain.");
        await loadStatus(true);
      }
    } catch {
      setMessage("Mining could not be started.");
    } finally {
      setStarting(false);
      startingRef.current = false;
    }
  }

  const running = Boolean(job && (job.status === "queued" || job.status === "running"));
  const delegated = Boolean(job && job.status === "completed" && job.result?.status === "delegated");
  const failed = Boolean(job && job.status === "failed");

  const sourceRows: Array<{ name: string; label: string; available: boolean; hint?: string }> = [
    { name: "slack", label: "Slack history", available: true },
    {
      name: "intercom",
      label: "Intercom conversations",
      available: intercom?.status === "connected" && intercom.enabled,
      hint: intercom?.status === "connected" ? undefined : "Connect first",
    },
    {
      name: "notion",
      label: "Notion pages",
      available: notion?.status === "connected" && Boolean(notion?.enabled),
      hint: notion?.status === "connected" ? undefined : "Connect first",
    },
    {
      name: "github",
      label: "GitHub docs",
      available: github?.status === "connected" && Boolean(github?.enabled),
      hint: github?.status === "connected" ? undefined : "Connect first",
    },
  ];
  const availableSources = sources.filter((name) => sourceRows.some((row) => row.name === name && row.available));

  return (
    <Panel className="company-settings-panel">
      <Stack gap="lg">
      <SectionHeader
        title="Bootstrap the Brain"
        hint="Mine existing corpora into the Learning Inbox. Machine-drafted, human-approved."
        actions={<Pickaxe aria-hidden="true" size={18} className="faint" />}
        style={{ margin: 0 }}
      />

      <div className="company-toggle-list">
        {sourceRows.map((row) => (
          <label key={row.name} style={{ opacity: row.available ? 1 : 0.55 }}>
            <span>
              <strong>{row.label}</strong>
              <small>{row.available ? "Available to mine" : row.hint ?? "Unavailable"}</small>
            </span>
            <input
              checked={sources.includes(row.name)}
              disabled={!row.available}
              onChange={(event) => toggleSource(row.name, event.target.checked)}
              type="checkbox"
            />
          </label>
        ))}
      </div>

      <div className={styles.setupForm}>
        <FieldStack label="Topic hint (optional)" htmlFor={`${fieldId}-topic`}>
          <TextAreaField
            id={`${fieldId}-topic`}
            maxLength={240}
            onChange={(event) => setTopicHint(event.target.value)}
            placeholder="e.g. refunds, KYC escalation, payout partners"
            rows={2}
            value={topicHint}
          />
        </FieldStack>
        <FieldStack label="Draft at most" htmlFor={`${fieldId}-cap`}>
          <SelectField id={`${fieldId}-cap`} onChange={(event) => setCap(Number(event.target.value))} value={cap}>
            {CAPS.map((option) => (
              <option key={option} value={option}>{option} candidates</option>
            ))}
          </SelectField>
        </FieldStack>
      </div>

      <Inline>
        <button
          className="primary-button"
          disabled={starting || running || checking || Boolean(statusError) || availableSources.length === 0}
          onClick={() => void start()}
          type="button"
        >
          {starting ? <LoaderCircle className="spin" size={14} /> : <Pickaxe size={14} />} Start mining
        </button>
        <span className="small faint" aria-live="polite">
          {checking && !job ? "Checking mining status…" : running
            ? "Mining… queued with the Company Brain."
            : delegated
              ? drafted > 0
                ? `Drafted ${drafted} candidate${drafted === 1 ? "" : "s"} → review them in Learning.`
                : "Mining delegated — drafts appear in the Learning Inbox as Saad works the task."
              : failed
                ? `Mining stopped (${job?.errorCode ?? "unknown"}). Drafts already created are kept.`
                : message}
        </span>
        {delegated && drafted > 0 ? <Check size={14} className="faint" /> : null}
      </Inline>
      {statusError ? (
        <Note tone="attention" role="alert" action={<button className="ui-note-action" disabled={checking} onClick={() => void loadStatus()} type="button">{checking ? "Retrying…" : "Retry mining status"}</button>}>
          {statusError}
        </Note>
      ) : null}
      </Stack>
    </Panel>
  );
}
