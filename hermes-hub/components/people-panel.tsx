"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Archive, LoaderCircle, ShieldAlert, UserMinus, UserRound, Users } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Note, Panel, Pill, SectionHeader, Tile, TileList } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";

export type PersonRow = {
  userId: string;
  email: string;
  role: string;
  membershipStatus: string;
  runtimeStatus: string | null;
  offboardingStatus: string | null;
  offboardingCurrentStep: string | null;
  offboardingErrorCode: string | null;
  archiveExpiresAt: string | null;
};

// revoke_google is retired, but offboardings that were mid-flight when it was
// removed still carry it, so its label stays here to keep those readable.
const STEP_LABEL: Record<string, string> = {
  revoke_google: "revoking Google access",
  archive: "sealing the encrypted archive",
  remove_container: "stopping the container",
  remove_composio: "retiring the app connections",
  remove_target: "detaching the runtime",
  finalize: "finishing up",
};

function statusChip(person: PersonRow): { label: string; busy?: boolean; alert?: boolean } {
  if (person.membershipStatus === "revoked") {
    return { label: "Retired" };
  }
  switch (person.offboardingStatus) {
    case "pending":
      return { label: "Retiring — queued", busy: true };
    case "running":
      return {
        label: `Retiring — ${STEP_LABEL[person.offboardingCurrentStep ?? ""] ?? "working"}`,
        busy: true,
      };
    case "failed":
      return { label: `Retirement failed (${person.offboardingErrorCode ?? "unknown"})`, alert: true };
    default:
      return { label: person.membershipStatus === "active" ? "Active" : person.membershipStatus };
  }
}

function OffboardDialog({
  person,
  retry,
  onError,
}: {
  person: PersonRow;
  retry: boolean;
  onError: (message: string | null) => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [typedEmail, setTypedEmail] = useState("");
  const [pending, setPending] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  async function submit() {
    if (pending) return;
    setPending(true);
    setDialogError(null);
    try {
      const response = await fetch("/api/company-settings/offboard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: person.userId, confirmEmail: typedEmail }),
      });
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (!response.ok) {
        setDialogError(payload?.error ?? "The workspace could not be retired.");
        setPending(false);
        return;
      }
      setPending(false);
      setOpen(false);
      setTypedEmail("");
      onError(null);
      router.refresh();
    } catch {
      setDialogError("The workspace could not be retired.");
      setPending(false);
    }
  }

  const confirmed = typedEmail.trim().toLowerCase() === person.email.toLowerCase();

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { setOpen(next); if (!next) setDialogError(null); }}>
      <Dialog.Trigger asChild>
        <button className="secondary-button" type="button" style={retry ? undefined : { color: "var(--attention)" }}>
          <UserMinus size={14} /> {retry ? "Retry from failed step" : "Offboard…"}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content learning-dialog">
          <Dialog.Title className="dialog-title">Retire {person.email}&#8217;s workspace</Dialog.Title>
          <Dialog.Description className="dialog-description">
            This is permanent. Here is exactly what happens:
          </Dialog.Description>

          <ol className="people-offboard-steps">
            <li>Sign-in is disabled immediately.</li>
            <li>Their private container is stopped and sealed.</li>
            <li>Google and Slack grants are revoked.</li>
            <li>
              An encrypted archive of their workspace is held for 30 days, then destroyed.
              Their content is never opened.
            </li>
          </ol>

          <label className="ui-field-stack people-offboard-confirm">
            <span className="ui-label">
              Type <strong>{person.email}</strong> to confirm
            </span>
            <span className="ui-field">
              <input
                autoComplete="off"
                onChange={(event) => setTypedEmail(event.target.value)}
                placeholder={person.email}
                value={typedEmail}
              />
            </span>
          </label>

          {dialogError ? (
            <Note tone="attention" icon={<ShieldAlert aria-hidden="true" />} role="alert">{dialogError}</Note>
          ) : null}

          <div className="dialog-actions">
            <Dialog.Close asChild>
              <button className="ghost-button" type="button">Cancel</button>
            </Dialog.Close>
            <button
              className="primary-button"
              disabled={!confirmed || pending}
              onClick={submit}
              style={{ background: "var(--attention)" }}
              type="button"
            >
              {pending ? <LoaderCircle className="spin" size={15} /> : <UserMinus size={15} />} Retire workspace
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function PeoplePanel({ people }: { people: PersonRow[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  const active = people.filter((person) => person.membershipStatus !== "revoked");
  const former = people.filter((person) => person.membershipStatus === "revoked");
  const busy = people.some(
    (person) => person.offboardingStatus === "pending" || person.offboardingStatus === "running",
  );

  // A retirement takes seconds; poll while one is in flight so the row moves
  // to Former members without a manual reload.
  // The hook never stops ticking, so the callback is the gate: nothing
  // refreshes (idle tick or tab-focus) unless a retirement is in flight.
  useAdaptivePoll(
    () => { if (busy) router.refresh(); },
    { activeMs: 5000, idleMs: 30_000, active: busy },
  );

  return (
    <Panel pad="md" className="people-panel">
      <SectionHeader title="People" count={active.length} hint="Memberships and workspace retirement" actions={<Users size={17} className="faint" aria-hidden="true" />} />

      <TileList well>
        {active.map((person, index) => {
          const chip = statusChip(person);
          return (
            <Tile
              static
              size="sm"
              index={index}
              key={person.userId}
              leading={<UserRound size={16} />}
              title={person.email}
              description={<>{person.role} · runtime {person.runtimeStatus ?? "not provisioned"}</>}
              trailing={(
                <>
                  <Pill tone={chip.alert ? "attention" : chip.busy ? "info" : "positive"} dot={!chip.busy}>
                    {chip.busy ? <LoaderCircle className="spin" aria-hidden="true" /> : null} {chip.label}
                  </Pill>
                  {person.offboardingStatus === "failed" || !person.offboardingStatus ? (
                    <OffboardDialog
                      onError={setError}
                      person={person}
                      retry={person.offboardingStatus === "failed"}
                    />
                  ) : null}
                </>
              )}
            />
          );
        })}
        {active.length === 0 ? <p className="small muted people-empty">No active members.</p> : null}
      </TileList>

      {former.length > 0 ? (
        <div className="people-former">
          <span className="ui-eyebrow" data-tone="muted">Former members</span>
          <TileList well>
            {former.map((person) => (
              <Tile
                static
                size="sm"
                key={person.userId}
                leading={<Archive size={15} />}
                title={person.email}
                description={person.archiveExpiresAt
                  ? `archive destroyed ${new Date(person.archiveExpiresAt).toLocaleDateString()}`
                  : "no archive held"}
                trailing={<Pill>Retired</Pill>}
              />
            ))}
          </TileList>
        </div>
      ) : null}

      {error ? <Note tone="attention" className="people-error" role="alert">{error}</Note> : null}
    </Panel>
  );
}
