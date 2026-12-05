"use client";

import styles from "@/components/manage-workspace.module.css";

import * as Dialog from "@radix-ui/react-dialog";
import { Ban, ExternalLink, LoaderCircle, Unplug, X } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  accountStatusTone,
  categoryLabel,
  composioAccountName,
  PermissionBadge,
  ToolkitLogo,
} from "@/components/composio/permission-badge";
import type {
  ComposioAccount,
  ComposioCatalogToolkit,
  ComposioTrigger,
  ComposioTriggerRecipe,
} from "@/components/composio/workspace";
import { Note, Pill, SectionHeader, StatusDot, Tile, TileList } from "@/components/ui";

// App detail drawer: right sheet on desktop, full-height dialog on small
// screens (the .connector-drawer class handles both). Shows what Saad may
// do with a toolkit — capabilities grouped Read / Draft / Act with approval
// / Triggers / Blocked — plus the caller's accounts and their per-account
// trigger recipes. Automations are off by default; each switch names the
// exact account it acts for. Sections separate by whitespace and wells,
// never by rules.

type RecipePhase = "idle" | "loading" | "ready" | "unavailable";

const CAPABILITY_ROWS = [
  {
    detail: "Bounded reads. No approval needed, results stay in your Personal Runtime.",
    key: "read" as const,
    title: "Read",
  },
  {
    detail: "Prepares drafts for you. Nothing is sent or published.",
    key: "draft" as const,
    title: "Draft",
  },
  {
    detail: "Each action waits for your one-tap approval and is used exactly once.",
    key: "approval" as const,
    title: "Act with approval",
  },
];

export function ComposioAppDetailDrawer({
  accounts,
  connectPending,
  onAddAccount,
  onCloseAutoFocus,
  onOpenChange,
  open,
  personalRuntimeReady,
  toolkit,
}: {
  /** The caller's non-revoked accounts for this toolkit. */
  accounts: ComposioAccount[];
  connectPending: boolean;
  onAddAccount: (toolkitSlug: string) => void;
  /**
   * The drawer is controlled with no Dialog.Trigger, so Radix has no element
   * to restore focus to on close; the opener passes this to send focus back
   * to the row that launched the drawer.
   */
  onCloseAutoFocus?: (event: Event) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  personalRuntimeReady: boolean;
  toolkit: ComposioCatalogToolkit | null;
}) {
  const [recipes, setRecipes] = useState<ComposioTriggerRecipe[]>([]);
  const [triggers, setTriggers] = useState<ComposioTrigger[]>([]);
  const [recipePhase, setRecipePhase] = useState<RecipePhase>("idle");
  const [pendingRecipe, setPendingRecipe] = useState<string | null>(null);
  const slug = toolkit?.slug ?? null;

  useEffect(() => {
    if (!open || slug === null) return;
    const controller = new AbortController();
    // Deferred a tick — the house idiom — so the drawer's first paint is not
    // blocked on the trigger fetch.
    const timer = window.setTimeout(() => {
      setRecipePhase("loading");
      fetch("/api/personal/composio/triggers", { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) throw new Error("triggers_unavailable");
          const payload = await response.json() as {
            recipes?: ComposioTriggerRecipe[];
            triggers?: ComposioTrigger[];
          };
          setRecipes(Array.isArray(payload.recipes) ? payload.recipes : []);
          setTriggers(Array.isArray(payload.triggers) ? payload.triggers : []);
          setRecipePhase("ready");
        })
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === "AbortError") return;
          setRecipePhase("unavailable");
        });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, slug]);

  if (!toolkit) return null;

  const blocked = toolkit.reviewState === "blocked";
  const comingSoon = toolkit.reviewState === "coming_soon";
  // NO_AUTH toolkits (Instacart, Hacker News, Yelp …) have no account to add:
  // no provider app to authorize, no key to paste. Offering "Add account"
  // started a connect flow Composio cannot complete, so the app read as broken
  // when it was ready to use. Undefined means the catalog did not say — assume
  // a connection is needed, which is the recoverable direction.
  const needsConnection = toolkit.capabilities?.requiresConnection !== false;
  const summary = toolkit.policySummary;
  const capabilityRows = blocked
    ? []
    : CAPABILITY_ROWS.filter((row) => (summary?.[row.key] ?? 0) > 0);
  const hasTriggers = !blocked && toolkit.capabilities?.triggers === true;
  const toolkitRecipes = recipes.filter((recipe) => recipe.toolkit === toolkit.slug);
  const addDisabled = !personalRuntimeReady || connectPending || blocked || comingSoon;
  const reviewBadges = [
    toolkit.reviewState === "pilot" ? <PermissionBadge key="pilot" kind="pilot" /> : null,
    comingSoon ? <PermissionBadge key="soon" kind="coming_soon" /> : null,
    blocked ? <PermissionBadge key="blocked" kind="blocked" /> : null,
  ].filter(Boolean);

  /** Recipe switch: POST creates a first trigger, PATCH flips an existing one. */
  async function toggleRecipe(account: ComposioAccount, recipe: ComposioTriggerRecipe) {
    const existing = triggers.find(
      (trigger) => trigger.accountId === account.id && trigger.recipeKey === recipe.key,
    );
    const pendingKey = `${account.id}:${recipe.key}`;
    setPendingRecipe(pendingKey);
    try {
      if (existing) {
        const response = await fetch(`/api/personal/composio/triggers/${existing.id}`, {
          body: JSON.stringify({ enabled: !existing.enabled }),
          headers: { "Content-Type": "application/json" },
          method: "PATCH",
        });
        if (!response.ok) throw new Error("Automation update failed.");
        setTriggers((current) => current.map((trigger) =>
          trigger.id === existing.id ? { ...trigger, enabled: !existing.enabled } : trigger,
        ));
      } else {
        const response = await fetch("/api/personal/composio/triggers", {
          body: JSON.stringify({ accountId: account.id, recipeKey: recipe.key }),
          headers: { "Content-Type": "application/json" },
          method: "POST",
        });
        if (response.status === 409) throw new Error("That automation is already on for this account.");
        if (!response.ok) throw new Error("The automation could not be turned on.");
        const payload = await response.json() as { trigger?: ComposioTrigger };
        if (payload.trigger) setTriggers((current) => [...current, payload.trigger as ComposioTrigger]);
      }
    } catch (actionError) {
      toast.error(actionError instanceof Error ? actionError.message : "Automation update failed.");
    } finally {
      setPendingRecipe(null);
    }
  }

  return (
    <Dialog.Root onOpenChange={onOpenChange} open={open}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className={`dialog-content connector-drawer ${styles.connectionDrawer}`} onCloseAutoFocus={onCloseAutoFocus}>
          <div className="connector-drawer-header">
            <div className="connector-logo connector-logo-lg"><ToolkitLogo size={22} slug={toolkit.slug} /></div>
            <div className="connector-drawer-heading">
              <Dialog.Title asChild>
                <h2 className="connector-drawer-title" title={toolkit.name}>{toolkit.name}</h2>
              </Dialog.Title>
              <Dialog.Description asChild>
                <p className="small faint">
                  {categoryLabel(toolkit.category) || "Reviewed app"} · Personal Runtime only
                </p>
              </Dialog.Description>
              {reviewBadges.length > 0 ? <div className="connector-badges">{reviewBadges}</div> : null}
            </div>
            <Dialog.Close asChild>
              <button aria-label="Close app details" className="icon-button" type="button">
                <X aria-hidden="true" size={17} />
              </button>
            </Dialog.Close>
          </div>

          <section className="connector-drawer-section">
            <SectionHeader as="h3" title="What Saad can do" />
            {blocked ? (
              <Note icon={<Ban aria-hidden="true" size={16} />} tone="attention">
                <strong>Reviewed and not allowed</strong>
                <span className="connector-note-copy">Hermes reviewed this app and blocks it for Personal use.</span>
              </Note>
            ) : capabilityRows.length === 0 && !hasTriggers ? (
              <p className="connector-drawer-empty">Actions for this app are still under review.</p>
            ) : (
              <TileList well>
                {capabilityRows.map((row) => (
                  <Tile
                    description={row.detail}
                    key={row.key}
                    size="sm"
                    static
                    title={row.title}
                    trailing={<PermissionBadge count={summary?.[row.key]} kind={row.key} />}
                  />
                ))}
                {hasTriggers ? (
                  <Tile
                    description="Optional automations, off by default. You pick the account and recipe."
                    size="sm"
                    static
                    title="Triggers"
                    trailing={<PermissionBadge kind="triggers" />}
                  />
                ) : null}
              </TileList>
            )}
          </section>

          {!blocked && !needsConnection ? (
            <section className="connector-drawer-section">
              <SectionHeader as="h3" title="Connection" />
              <Note icon={<Unplug aria-hidden="true" size={16} />} tone="positive">
                No sign-in needed. This app has no account to connect — Saad can use it right away.
              </Note>
            </section>
          ) : null}

          {!blocked && needsConnection ? (
            <section className="connector-drawer-section">
              <SectionHeader as="h3" count={accounts.length > 0 ? accounts.length : undefined} title="Your accounts" />
              {accounts.length === 0 ? (
                <p className="connector-drawer-empty">
                  {comingSoon
                    ? "This app is not available to connect yet."
                    : "No accounts connected yet. You can connect more than one — for example work and personal."}
                </p>
              ) : (
                <TileList well>
                  {accounts.map((account) => (
                    <Tile
                      key={account.id}
                      leading={<StatusDot tone={accountStatusTone(account.status)} />}
                      leadingTone="bare"
                      size="sm"
                      static
                      title={<>
                        {account.label ? <Pill tone="accent">{account.label}</Pill> : null}
                        <span className="connector-account-hint" title={account.providerHint ?? undefined}>
                          {account.providerHint ?? "Connected account"}
                        </span>
                      </>}
                    />
                  ))}
                </TileList>
              )}
            </section>
          ) : null}

          {hasTriggers && accounts.length > 0 ? (
            <section className="connector-drawer-section">
              <SectionHeader as="h3" title="Automations" />
              {recipePhase === "loading" || recipePhase === "idle" ? (
                <p className="connector-drawer-empty connector-drawer-loading" role="status"><LoaderCircle aria-hidden="true" className="spin" size={13} /> Loading automations…</p>
              ) : recipePhase === "unavailable" ? (
                <p className="connector-drawer-empty">Automations are unavailable right now.</p>
              ) : toolkitRecipes.length === 0 ? (
                <p className="connector-drawer-empty">No reviewed automation recipes for this app yet.</p>
              ) : (
                <div className="ui-stack">
                  {accounts.map((account) => (
                    <div className="connector-drawer-account ui-stack" data-gap="sm" key={account.id}>
                      <span className="ui-eyebrow" data-tone="muted">{composioAccountName(account)}</span>
                      <TileList well>
                        {toolkitRecipes.map((recipe) => {
                          const existing = triggers.find(
                            (trigger) => trigger.accountId === account.id && trigger.recipeKey === recipe.key,
                          );
                          const enabled = existing?.enabled === true;
                          const pendingKey = `${account.id}:${recipe.key}`;
                          return (
                            <Tile
                              align="start"
                              description={recipe.description}
                              key={recipe.key}
                              meta={(
                                <span className="connector-recipe-fields">
                                  Delivers: {recipe.fields.length > 0 ? recipe.fields.join(" · ") : "no data fields"}
                                </span>
                              )}
                              size="sm"
                              static
                              title={recipe.name}
                              trailing={pendingRecipe === pendingKey ? (
                                <LoaderCircle aria-hidden="true" className="spin" size={16} />
                              ) : (
                                <button
                                  aria-checked={enabled}
                                  aria-label={`${recipe.name} for ${composioAccountName(account)}`}
                                  className="connector-switch"
                                  disabled={pendingRecipe !== null || !personalRuntimeReady}
                                  onClick={() => void toggleRecipe(account, recipe)}
                                  role="switch"
                                  type="button"
                                />
                              )}
                            />
                          );
                        })}
                      </TileList>
                    </div>
                  ))}
                </div>
              )}
              <p className="small faint">Automations are off by default and act only for the account you pick.</p>
            </section>
          ) : null}

          {!blocked && needsConnection ? (
            <div className="connector-drawer-footer">
              <button
                className="primary-button"
                disabled={addDisabled}
                onClick={() => onAddAccount(toolkit.slug)}
                type="button"
              >
                {connectPending
                  ? <LoaderCircle aria-hidden="true" className="spin" size={15} />
                  : <ExternalLink aria-hidden="true" size={15} />}
                {comingSoon ? "Coming soon" : accounts.length > 0 ? "Add another account" : "Add account"}
              </button>
            </div>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
