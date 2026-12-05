"use client";

import { Check, Copy, Download, LoaderCircle, PackageOpen, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { SaadMascot } from "@/components/saad-mascot";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { formatByteSize, formatRelativeDeadline } from "@/lib/i18n";
import { Note, Panel, SectionHeader, Stack } from "@/components/ui";
import styles from "./manage-workspace.module.css";

type ExportState = {
  status: "idle" | "preparing" | "ready" | "failed" | "expired";
  errorCode: string | null;
  expiresAt: string | null;
  sizeBytes: number | null;
  passphrase?: string;
  downloadUrl?: string;
};

const IDLE: ExportState = { status: "idle", errorCode: null, expiresAt: null, sizeBytes: null };

function failureCopy(errorCode: string | null): string {
  switch (errorCode) {
    case "container_unavailable":
      return "Your Saad isn't running right now — try again once it's back.";
    case "too_large":
      return "Your workspace is too large to export in one file — contact support.";
    case "nothing_to_export":
      return "There is nothing in your workspace to export yet.";
    default:
      return "The export failed — try again, and contact support if it keeps failing.";
  }
}

/** Settings › "Your data": Takeout. Poll-driven so the states the worker moves
 *  through (preparing → ready → expired) render without a refresh. The
 *  passphrase arrives exactly once from the status endpoint and lives only in
 *  this component's memory until dismissed — same "Copy once" pattern as the
 *  computer pairing token. */
export function PersonalExportCard() {
  const [state, setState] = useState<ExportState>(IDLE);
  const [passphrase, setPassphrase] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/personal/export", { cache: "no-store" });
      const body = await response.json().catch(() => undefined);
      if (!response.ok) return; // status is decoration; failing to read it is not an error state
      setState(body as ExportState);
      if (typeof body.passphrase === "string") setPassphrase(body.passphrase);
    } catch {
      // Network blips during polling are ignored; the next tick retries.
    }
  }, []);

  useEffect(() => {
    // Fetch-on-mount; state lands in async continuations, not during the
    // effect. Suppressed the same way conversation-share-dialog.tsx does.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // Poll only while the worker is packing. The hook never stops ticking, so
  // the callback is the gate: idle ticks and the refresh-on-focus are no-ops.
  const preparing = state.status === "preparing";
  useAdaptivePoll(
    () => { if (preparing) void load(); },
    { activeMs: 5000, idleMs: 30_000, active: preparing },
  );

  async function requestExport() {
    setRequesting(true);
    setError(null);
    setPassphrase(null);
    try {
      const response = await fetch("/api/personal/export", { method: "POST" });
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(body?.error || "Your export could not be started.");
      setState({ ...IDLE, status: "preparing" });
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Your export could not be started.");
    } finally {
      setRequesting(false);
    }
  }

  async function copyPassphrase() {
    if (!passphrase) return;
    try {
      await navigator.clipboard.writeText(passphrase);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setError("Copy failed — select the passphrase and copy it manually.");
    }
  }

  return (
    <Panel as="article" className="export-card">
      <Stack>
      <SectionHeader title="Export my workspace" actions={<PackageOpen aria-hidden="true" className="faint" size={17} />} style={{ margin: 0 }} />
      <p className={styles.sectionCopy} style={{ marginTop: -4 }}>
        Conversations, memory, and files from your private runtime, packaged for
        you alone. The archive is encrypted to a passphrase only you see.
      </p>

      {state.status === "preparing" ? (
        <Note tone="info" role="status" icon={<LoaderCircle aria-hidden="true" className="spin" />}>
          Packing your workspace… this can take a minute.
        </Note>
      ) : null}

      {state.status === "ready" && state.downloadUrl ? (
        <div className="export-ready">
          <SaadMascot state="complete" size="mini" />
          <div>
            <strong>Your workspace is packed.</strong>
            <small>
              {state.sizeBytes ? `${formatByteSize(state.sizeBytes)} · ` : ""}
              expires {state.expiresAt ? formatRelativeDeadline(state.expiresAt) : "in 24 hours"}
            </small>
          </div>
          <a className="primary-button" download href={state.downloadUrl}>
            <Download aria-hidden="true" size={15} /> Download
          </a>
        </div>
      ) : null}

      {passphrase ? (
        <Note tone="positive" icon={<ShieldCheck aria-hidden="true" />} role="status">
          <div className="ui-stack" data-gap="sm">
            <strong>Copy this passphrase now — it is shown once.</strong>
            <code className={styles.exportCode}>{passphrase}</code>
            <small>
              Decrypt with: <code>openssl enc -d -aes-256-cbc -pbkdf2 -in saad-workspace-….tar.gz.enc | tar -xz</code>
            </small>
            <div><button className="ghost-button" onClick={() => void copyPassphrase()} type="button">
              {copied ? <Check aria-hidden="true" size={14} /> : <Copy aria-hidden="true" size={14} />}
              {copied ? "Copied" : "Copy"}
            </button></div>
          </div>
        </Note>
      ) : null}

      {state.status === "expired" ? (
        <Note>This export expired. Prepare a fresh one whenever you need it.</Note>
      ) : null}

      {state.status === "failed" ? (
        <Note tone="attention" role="alert">{failureCopy(state.errorCode)}</Note>
      ) : null}

      {error ? <Note tone="attention" role="alert">{error}</Note> : null}

      {state.status !== "preparing" ? (
        <div className={styles.setupActions}>
          <button
            className="primary-button export-request"
            disabled={requesting}
            onClick={() => void requestExport()}
            type="button"
          >
            {requesting
              ? <LoaderCircle aria-hidden="true" className="spin" size={15} />
              : <PackageOpen aria-hidden="true" size={15} />}
            {state.status === "ready" ? "Prepare a new export" : "Prepare export"}
          </button>
          <p className="export-policy">Leaving Stack? Your workspace is archived encrypted for 30 days, then destroyed.</p>
        </div>
      ) : (
        <p className={`small faint export-policy`} style={{ margin: 0 }}>Leaving Stack? Your workspace is archived encrypted for 30 days, then destroyed.</p>
      )}
      </Stack>
    </Panel>
  );
}
