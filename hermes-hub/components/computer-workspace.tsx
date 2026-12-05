"use client";

// SHELVED (ship-or-shelve decision, 2026-08-07 completeness sweep — see
// docs/COVERAGE_LEDGER.md "Ship-or-shelve the Computers page"). No Hermes
// Companion client exists yet, so this surface must not mint real pairing
// tokens for imaginary software. The enrollment form is replaced by an honest
// coming-soon state; POST /api/computers is env-gated to 501 behind
// COMPANION_ENROLLMENT_ENABLED. Paired-device rendering is kept for any
// existing rows (there are none in production) so revoke still works.
//
// When Companion ships, restore enrollment and add: token TTL display
// ("expires in 10 min"), device health ping ("last seen 2m ago"), and the
// pending→active transition driven by the companion's first check-in.
// Decision owner: completeness sweep audit.

import { BellRing, Check, Laptop, LoaderCircle, Power } from "lucide-react";
import { useRef, useState } from "react";
import { SaadMascot } from "@/components/saad-mascot";
import { Note, Panel, Pill, StatusDot, Tile, TileList } from "@/components/ui";
import { disconnectComputer, requestCompanionNotification } from "@/lib/hermes/computer-client";
import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "./manage-workspace.module.css";

type Device = { id: string; name: string; platform: string; status: string; permissionMode: string; allowedApplications: string[]; maximumActionLevel: number; lastSeenAt: string | null };

/** "ask_first" → "Ask first": raw enum values from the row, made readable. */
function humanize(value: string): string {
  const text = value.replace(/[_-]+/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : value;
}

function deviceTone(status: string): "positive" | "attention" | "muted" {
  if (status === "revoked") return "muted";
  if (status === "active") return "positive";
  return "attention";
}

export function ComputerWorkspace({ initialDevices }: { initialDevices: Device[] }) {
  const [devices, setDevices] = useState(initialDevices);
  const [error, setError] = useState<string | null>(null);
  const [notified, setNotified] = useState<"preview" | "recorded" | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const inFlight = useRef(false);

  async function requestNotify() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending("interest");
    setError(null);
    try {
      setNotified(await requestCompanionNotification());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Your interest could not be recorded.");
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }

  async function revoke(deviceId: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(deviceId);
    setError(null);
    try {
      await disconnectComputer(deviceId);
      setDevices((current) => current.map((device) => device.id === deviceId ? { ...device, status: "revoked" } : device));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Computer could not be disconnected.");
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }

  return (
    <div className={`browser-control-grid ui-stack ${styles.page}`} data-gap="lg">
      <WorkspacePageHeader eyebrow="Agent tools" title="Computers" description="Manage paired devices and their access to your workspace." />
      {error ? <Note role="alert" tone="attention">{error}</Note> : null}

      <Panel as="section" className="companion-shelved" pad="lg">
        <SaadMascot state="resting" size="compact" />
        <h2>Your computer, later.</h2>
        <p>
          Saad will be able to work on your own machine through Hermes Companion —
          a small app that keeps every action local and asks first. It isn&apos;t
          ready yet.
        </p>
        {notified ? (
          <Note icon={<Check aria-hidden="true" size={15} />} role="status" tone="positive">
            {notified === "preview" ? "Preview only. No notification request was saved." : "Your interest was saved. We’ll let you know when Companion is ready."}
          </Note>
        ) : (
          <button className="primary-button" disabled={pending !== null} onClick={requestNotify} type="button">
            {pending === "interest" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <BellRing aria-hidden="true" size={15} />} Notify me
          </button>
        )}
        <span className="companion-note">
          Nothing is paired yet — no pairing tokens exist until Companion ships.
        </span>
      </Panel>

      {devices.length ? (
        <Panel as="section" className="browser-form-card" pad="md">
          <header className="browser-form-head">
            <span className="browser-card-icon"><Laptop aria-hidden="true" size={19} /></span>
            <div><h2 className="ui-section-title">Paired computers</h2><p className="ui-section-hint">Companion is paused; revoking still cancels queued and running work.</p></div>
          </header>
          <TileList className="browser-profile-list computer-device-list" well>
            {devices.map((device) => (
              <Tile
                description={`${humanize(device.platform)} · ${humanize(device.permissionMode)} · up to level ${device.maximumActionLevel}`}
                key={device.id}
                leading={<StatusDot tone={deviceTone(device.status)} />}
                leadingTone="bare"
                meta={device.lastSeenAt ? <time dateTime={device.lastSeenAt}>Last seen {new Date(device.lastSeenAt).toLocaleString()}</time> : <span>Never checked in</span>}
                size="sm"
                static
                title={<>{device.name}<Pill tone={device.status === "active" ? "positive" : device.status === "revoked" ? "neutral" : "attention"}>{humanize(device.status)}</Pill></>}
                trailing={device.status !== "revoked" ? (
                  <button aria-label={`Disconnect ${device.name}`} className="text-button" disabled={pending !== null} onClick={() => revoke(device.id)} type="button">
                    {pending === device.id ? <LoaderCircle aria-hidden="true" className="spin" size={12} /> : <Power aria-hidden="true" size={12} />} {pending === device.id ? "Disconnecting…" : "Disconnect"}
                  </button>
                ) : undefined}
              />
            ))}
          </TileList>
        </Panel>
      ) : null}
    </div>
  );
}
