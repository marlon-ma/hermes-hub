"use client";

import { Building2, LoaderCircle, LockKeyhole, Share2, ShieldAlert, UserRound, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { FormEvent, useRef, useState, useTransition } from "react";
import { FieldStack, Note, Panel, Pill, SectionHeader, SelectField, TextField, Tile, TileList } from "@/components/ui";
import { REDACTION_KIND_LABELS } from "@/lib/redaction-patterns";

export type ShareGrant = {
  expiresAt: string | null;
  granteeLabel: string;
  granteeType: "user" | "organization";
  id: string;
  officeVisibility: string;
  role: string;
  scope: "tasks" | "chat" | "both";
};

const SCOPE_LABELS: Record<ShareGrant["scope"], string> = {
  tasks: "Tasks",
  chat: "Chat",
  both: "Tasks + Chat",
};

// What each role permits, from the grant policies in the agent-hub migration:
// viewer sees the shared page; runner/collaborator/manager pass the "can run"
// check (collaborators may also publish to the shared workspace); manager
// alone passes "can manage", which is what the share RPCs require.
const ROLE_HELP: Record<string, string> = {
  viewer: "Can open this agent's shared page and see what you publish. Nothing else.",
  runner: "Everything a viewer sees, plus starting their own private sessions with it.",
  collaborator: "Everything a runner can, plus publishing outputs to the shared workspace.",
  manager: "Everything a collaborator can, plus changing this agent's sharing and configuration.",
};

type SensitiveWarning = {
  detected: number;
  counts: Record<string, number>;
  sample: string | null;
};

type Notice = { text: string; tone: "error" | "success" };

function expiryLabel(expiresAt: string | null): string | null {
  if (!expiresAt) return null;
  const remaining = Date.parse(expiresAt) - Date.now();
  if (Number.isNaN(remaining)) return null;
  if (remaining <= 0) return "expired";
  const days = Math.ceil(remaining / 86_400_000);
  return days === 1 ? "expires today" : `expires in ${days}d`;
}

export function AgentSharingForm({ agentId, initialGrants, owner = true }: { agentId: string; initialGrants: ShareGrant[]; owner?: boolean }) {
  const router = useRouter();
  const [shareAll, setShareAll] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("runner");
  const [officeVisibility, setOfficeVisibility] = useState("summary");
  const [expiresInDays, setExpiresInDays] = useState("0");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [warning, setWarning] = useState<SensitiveWarning | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const mutation = useRef(false);
  // Phase 1 shares the task board only; the API rejects anything else, so the
  // form states it instead of offering greyed-out choices.
  const scope: ShareGrant["scope"] = "tasks";

  function revoke(grant: ShareGrant) {
    if (mutation.current) return;
    mutation.current = true;
    setNotice(null);
    setRevoking(grant.id);
    startTransition(async () => {
      try {
      const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/shares`, {
        body: JSON.stringify({ grantId: grant.id }),
        headers: { "Content-Type": "application/json" },
        method: "DELETE",
      });
      const body = await response.json().catch(() => undefined) as { error?: string } | undefined;
      setRevoking(null);
      setConfirmRevoke(null);
      if (!response.ok) { setNotice({ text: body?.error || "Access could not be removed.", tone: "error" }); return; }
      setNotice({ text: `Removed access for ${grant.granteeLabel}.`, tone: "success" });
      router.refresh();
      } catch {
        setNotice({ text: "Access could not be removed. Check your connection and try again.", tone: "error" });
      } finally { mutation.current = false; setRevoking(null); }
    });
  }

  function sendShare(forceConfirm: boolean) {
    if (mutation.current) return;
    mutation.current = true;
    setNotice(null);
    setWarning(null);
    const recipient = shareAll ? "everyone at Stack" : email.trim();
    startTransition(async () => {
      try {
      const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/shares`, {
        body: JSON.stringify({
          confirmedSensitive: forceConfirm,
          email,
          expiresInDays: Number(expiresInDays),
          officeVisibility,
          role,
          scope,
          shareAll,
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = await response.json().catch(() => undefined) as { error?: string; sensitive?: SensitiveWarning } | undefined;
      if (!response.ok) {
        if (response.status === 409 && body?.sensitive) {
          setWarning(body.sensitive);
          return;
        }
        setNotice({ text: body?.error || "Sharing could not be updated.", tone: "error" });
        return;
      }
      setEmail("");
      setNotice({ text: `Shared with ${recipient} — they'll find it under Shared with you.`, tone: "success" });
      router.refresh();
      } catch {
        setNotice({ text: "Sharing could not be updated. Your inputs are saved here; check your connection and try again.", tone: "error" });
      } finally { mutation.current = false; }
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    sendShare(false);
  }

  const warningSummary = warning
    ? Object.entries(warning.counts).map(([kind, amount]) => `${REDACTION_KIND_LABELS[kind as keyof typeof REDACTION_KIND_LABELS] ?? kind} ×${amount}`).join(" · ") || `${warning.detected} matches`
    : "";

  return (
    <div className="agent-share-layout">
      <Panel as="form" pad="md" className="agent-share-card" onChangeCapture={() => setWarning(null)} onSubmit={submit}>
        <SectionHeader as="h2" title="Invite people" />
        <div className="agent-share-scope ui-well" role="group" aria-label="Share with">
          <Tile
            size="sm"
            aria-pressed={!shareAll}
            selected={!shareAll}
            disabled={isPending}
            leading={<UserRound size={16} />}
            leadingTone={!shareAll ? "accent" : undefined}
            title="A teammate"
            description="Choose one Stack employee"
            onClick={() => { setShareAll(false); setWarning(null); }}
          />
          <Tile
            size="sm"
            aria-pressed={shareAll}
            selected={shareAll}
            disabled={isPending}
            leading={<Building2 size={16} />}
            leadingTone={shareAll ? "accent" : undefined}
            title="All of Stack"
            description="Visible across the company Office"
            onClick={() => { setShareAll(true); setWarning(null); }}
          />
        </div>
        <div className="agent-share-fields">
          {!shareAll ? (
            <FieldStack label="Work email" htmlFor="sharing-email">
              <TextField id="sharing-email" autoComplete="email" disabled={isPending} type="email" onChange={(event) => setEmail(event.target.value)} placeholder="teammate@example.com" required value={email} />
            </FieldStack>
          ) : null}
          <div className="ui-field-stack">
            <SelectField label="Role" aria-describedby="sharing-role-help" disabled={isPending} onChange={(event) => setRole(event.target.value)} value={role}>
              <option value="viewer">Viewer · inspect published work</option>
              <option value="runner">Runner · start private sessions</option>
              <option value="collaborator">Collaborator · publish workspace outputs</option>
              <option value="manager">Manager · manage configuration and sharing</option>
            </SelectField>
            <span className="ui-field-help" id="sharing-role-help">{ROLE_HELP[role] ?? ""}</span>
          </div>
          <div className="agent-share-fields-row">
            <SelectField label="Office visibility" disabled={isPending} onChange={(event) => setOfficeVisibility(event.target.value)} value={officeVisibility}>
              <option value="presence">Presence only</option><option value="summary">Status and summary</option><option value="activity">Activity summaries</option><option value="outputs">Published outputs</option>
            </SelectField>
            <SelectField label="Access expires" disabled={isPending} onChange={(event) => setExpiresInDays(event.target.value)} value={expiresInDays}>
              <option value="0">Never</option><option value="7">In 7 days</option><option value="30">In 30 days</option>
            </SelectField>
          </div>
        </div>
        {warning ? (
          <Note tone="attention" className="agent-share-warning" icon={<ShieldAlert aria-hidden="true" />} role="alert">
            <strong>Sensitive content detected in task output</strong>
            <span>{warningSummary}{warning.sample ? ` — e.g. “${warning.sample.slice(0, 120)}…”` : ""}</span>
            <span>Attachment files are not shared. Confirm below to share the task board as-is.</span>
          </Note>
        ) : null}
        <Note tone="positive" className="agent-share-boundary" icon={<LockKeyhole aria-hidden="true" />}>
          <strong>What they can see</strong>
          <span>Tasks · this agent&apos;s task board. Chat sharing isn&apos;t available yet.</span>
          <span>Memory, credentials, files, and private sessions are never included.</span>
        </Note>
        <div className="agent-share-actions">
          <p aria-live="polite" data-tone={notice?.tone} role={notice?.tone === "error" ? "alert" : undefined}>{notice?.text ?? ""}</p>
          <button className="primary-button" disabled={isPending} type="submit">{isPending ? <LoaderCircle className="spin" size={15} /> : <Share2 size={15} />} Share workspace</button>
        </div>
        {warning ? (
          <div className="agent-share-actions" data-align="end">
            <button className="secondary-button" disabled={isPending} type="button" onClick={() => sendShare(true)}>Share anyway</button>
            <button className="secondary-button" disabled={isPending} type="button" onClick={() => setWarning(null)}>Cancel</button>
          </div>
        ) : null}
      </Panel>
      <Panel pad="md" className="agent-share-card">
        <SectionHeader as="h2" title="People with access" count={initialGrants.length + 1} />
        <TileList well>
          <Tile static size="sm" leading={<UserRound size={16} />} leadingTone="accent" title="You" description={owner ? "Owner · full control" : "Manager · can manage sharing"} />
          {initialGrants.map((grant) => {
            const expiry = expiryLabel(grant.expiresAt);
            const icon = grant.granteeType === "organization" ? <Building2 size={16} /> : <UserRound size={16} />;
            if (confirmRevoke === grant.id) {
              return (
                <Tile
                  static
                  size="sm"
                  key={grant.id}
                  leading={icon}
                  leadingTone="attention"
                  title={`Remove access for ${grant.granteeLabel}?`}
                  description="They lose the shared workspace immediately."
                  trailing={(
                    <>
                      <button className="soft-button" disabled={isPending} onClick={() => setConfirmRevoke(null)} type="button">Keep</button>
                      <button className="soft-button agent-lifecycle-danger" disabled={isPending} onClick={() => revoke(grant)} type="button">
                        {revoking === grant.id ? <LoaderCircle className="spin" size={13} /> : <X size={13} />} Remove
                      </button>
                    </>
                  )}
                />
              );
            }
            return (
              <Tile
                static
                size="sm"
                key={grant.id}
                leading={icon}
                title={grant.granteeLabel}
                description={<>{SCOPE_LABELS[grant.scope] ?? grant.scope} · {grant.officeVisibility}</>}
                meta={<><Pill>{grant.role}</Pill>{expiry ? <span>{expiry}</span> : null}</>}
                trailing={(
                  <button
                    aria-label={`Remove access for ${grant.granteeLabel}`}
                    className="agent-share-revoke"
                    disabled={isPending}
                    onClick={() => { setNotice(null); setConfirmRevoke(grant.id); }}
                    type="button"
                  >
                    <X size={13} />
                  </button>
                )}
              />
            );
          })}
        </TileList>
      </Panel>
    </div>
  );
}
