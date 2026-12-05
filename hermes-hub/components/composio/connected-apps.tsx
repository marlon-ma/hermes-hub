"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { CircleAlert, LoaderCircle, Unplug, X } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { ComposioAccountMenu } from "@/components/composio/account-menu";
import { accountStatusTone, composioAccountName, formatTimestamp, ShimmerTile, ToolkitLogo } from "@/components/composio/permission-badge";
import { toolkitDisplayName } from "@/lib/composio/catalog";
import type { ComposioAccount, ComposioCatalogToolkit, FetchPhase } from "@/components/composio/workspace";
import { SaadMascot } from "@/components/saad-mascot";
import { EmptyState, Note, Panel, PanelBand, Pill, StatusDot, Tile, TileList } from "@/components/ui";

// Connected tab: the caller's Composio accounts grouped by app. Each group is
// a panel with a tonal band (logo + name + "View app"); each account is a
// tile — health dot, label, masked hint, last check — with a kebab menu for
// reconnect / turn on-off / disconnect. Disconnect asks for confirmation in
// a real dialog — it revokes a live provider grant, not just a row.

function statusLabel(status: ComposioAccount["status"]): string {
  if (status === "disabled") return "Turned off";
  if (status === "error") return "Needs attention";
  if (status === "revoked") return "Disconnected";
  return "Healthy";
}

export function ComposioConnectedApps({
  accounts,
  busy,
  catalog,
  onDisconnect,
  onExplore,
  onOpenToolkit,
  onReconnect,
  onRetry,
  onSetEnabled,
  pendingAccountId,
  personalRuntimeReady,
  phase,
}: {
  /** Non-revoked accounts only; the workspace filters. */
  accounts: ComposioAccount[];
  busy: boolean;
  catalog: ComposioCatalogToolkit[];
  /** Rejects (and toasts) on failure so the confirm dialog can stay open. */
  onDisconnect: (account: ComposioAccount) => Promise<void>;
  onExplore: () => void;
  onOpenToolkit: (slug: string) => void;
  onReconnect: (account: ComposioAccount) => void;
  onRetry: () => void;
  onSetEnabled: (account: ComposioAccount, enabled: boolean) => void;
  pendingAccountId: string | null;
  personalRuntimeReady: boolean;
  phase: FetchPhase;
}) {
  const [confirmAccount, setConfirmAccount] = useState<ComposioAccount | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);

  const groups: { accounts: ComposioAccount[]; slug: string }[] = [];
  for (const account of accounts) {
    const group = groups.find((entry) => entry.slug === account.toolkit);
    if (group) group.accounts.push(account);
    else groups.push({ accounts: [account], slug: account.toolkit });
  }

  function toolkitName(slug: string): string {
    return toolkitDisplayName(slug, catalog);
  }

  async function confirmDisconnect() {
    if (!confirmAccount) return;
    setConfirmPending(true);
    try {
      await onDisconnect(confirmAccount);
      setConfirmAccount(null);
    } catch {
      // The workspace already surfaced the failure; keep the dialog open so
      // the user can retry or cancel.
    } finally {
      setConfirmPending(false);
    }
  }

  return (
    <>
      {phase === "loading" ? (
        <TileList aria-label="Loading connected apps" className="connector-accounts" role="status" well>
          <ShimmerTile />
          <ShimmerTile />
        </TileList>
      ) : null}

      {phase === "error" ? (
        <Note className="connection-load-error" icon={<CircleAlert aria-hidden="true" size={16} />} role="alert" tone="attention">
          <strong>Your connected apps could not be loaded</strong>
          <span className="connector-note-copy">
            Existing connections are unaffected.{" "}
            <button className="text-button" onClick={onRetry} type="button">Try again</button>
          </span>
        </Note>
      ) : null}

      {phase === "ready" && accounts.length === 0 ? (
        <EmptyState
          actions={<button className="secondary-button" onClick={onExplore} type="button">Discover apps</button>}
          className="connector-empty"
          description="Connect the tools you use to let Saad help with your work. Your connections stay private to you."
          icon={<SaadMascot decorative size="compact" state="resting" />}
          title="Connect your first app"
        />
      ) : null}

      {phase === "ready" && groups.length > 0 ? (
        <div className="ui-stack connector-groups">
          {groups.map((group, index) => (
            <Panel
              aria-label={toolkitName(group.slug)}
              as="section"
              className="connector-group ui-rise"
              key={group.slug}
              pad="none"
              style={{ "--i": index } as CSSProperties}
            >
              <PanelBand
                actions={(
                  <button
                    aria-haspopup="dialog"
                    className="text-button"
                    onClick={() => onOpenToolkit(group.slug)}
                    type="button"
                  >
                    View app
                  </button>
                )}
                hint={`${group.accounts.length} ${group.accounts.length === 1 ? "account" : "accounts"}`}
                title={(
                  <span className="connector-group-title">
                    <span className="connector-logo"><ToolkitLogo size={16} slug={group.slug} /></span>
                    <span className="connector-group-name" title={toolkitName(group.slug)}>{toolkitName(group.slug)}</span>
                  </span>
                )}
              />
              <TileList className="connector-accounts">
                {group.accounts.map((account) => {
                  const lastChecked = formatTimestamp(account.lastCheckedAt);
                  const rowPending = pendingAccountId === account.id;
                  return (
                    <Tile
                      className="connector-account-row"
                      data-pending={rowPending ? "true" : undefined}
                      description={`${statusLabel(account.status)}${lastChecked ? ` · Checked ${lastChecked}` : ""}`}
                      key={account.id}
                      leading={<StatusDot tone={accountStatusTone(account.status)} />}
                      leadingTone="bare"
                      static
                      title={<>
                        {account.label ? <Pill tone="accent">{account.label}</Pill> : null}
                        <span className="connector-account-hint" title={account.providerHint ?? undefined}>
                          {account.providerHint ?? `${toolkitName(account.toolkit)} account`}
                        </span>
                      </>}
                      trailing={rowPending ? (
                        <LoaderCircle aria-hidden="true" className="spin" size={16} />
                      ) : (
                        <ComposioAccountMenu
                          account={account}
                          disabled={busy || !personalRuntimeReady}
                          onDisconnect={() => setConfirmAccount(account)}
                          onReconnect={() => onReconnect(account)}
                          onSetEnabled={(enabled) => onSetEnabled(account, enabled)}
                        />
                      )}
                    />
                  );
                })}
              </TileList>
            </Panel>
          ))}
        </div>
      ) : null}

      <Dialog.Root
        onOpenChange={(open) => { if (!confirmPending && !open) setConfirmAccount(null); }}
        open={confirmAccount !== null}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay" />
          <Dialog.Content className="dialog-content">
            <div className="ui-inline" data-justify="between" style={{ alignItems: "flex-start", flexWrap: "nowrap", gap: 18 }}>
              <div>
                <Dialog.Title className="dialog-title">
                  Disconnect {confirmAccount ? composioAccountName(confirmAccount) : "account"}?
                </Dialog.Title>
                <Dialog.Description className="dialog-description">
                  Saad loses access to this {confirmAccount ? toolkitName(confirmAccount.toolkit) : ""} account
                  and its automations stop. Composio revokes the provider authorization; you can reconnect at
                  any time.
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button aria-label="Close" className="icon-button" disabled={confirmPending} type="button">
                  <X aria-hidden="true" size={17} />
                </button>
              </Dialog.Close>
            </div>
            <div className="dialog-actions">
              <Dialog.Close asChild>
                <button className="ghost-button" disabled={confirmPending} type="button">Cancel</button>
              </Dialog.Close>
              <button
                className="primary-button"
                disabled={confirmPending}
                onClick={() => void confirmDisconnect()}
                type="button"
              >
                {confirmPending
                  ? <LoaderCircle aria-hidden="true" className="spin" size={15} />
                  : <Unplug aria-hidden="true" size={15} />}
                Disconnect
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
