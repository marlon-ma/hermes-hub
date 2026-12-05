"use client";

import { LockKeyhole, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ComposioAppDetailDrawer } from "@/components/composio/app-detail-drawer";
import { ComposioAppDirectory } from "@/components/composio/app-directory";
import { ComposioAutomationList } from "@/components/composio/automation-list";
import { ComposioConnectedApps } from "@/components/composio/connected-apps";
import { composioAccountName } from "@/components/composio/permission-badge";
import { SaadMascot } from "@/components/saad-mascot";
import { Note, StatTiles } from "@/components/ui";
import { toolkitDisplayName } from "@/lib/composio/catalog";

// Composio Connections workspace (behind HERMES_COMPOSIO_ENABLED): one
// unframed surface with Connected / Discover / Automations tabs, replacing
// the legacy Google/Engineering/Tools trio. The workspace owns the two
// shared data stores — the reviewed catalog and the caller's accounts — so
// the tabs and the app drawer never disagree about either.

// ---- Wire types (mirror the /api/personal/composio DTOs) -----------------

export type ComposioAccountStatus = "active" | "disabled" | "revoked" | "error";

export type ComposioAccount = {
  createdAt: string | null;
  id: string;
  label: string | null;
  lastCheckedAt: string | null;
  providerHint: string | null;
  revokedAt: string | null;
  status: ComposioAccountStatus;
  toolkit: string;
};

export type ComposioReviewState = "available" | "pilot" | "coming_soon" | "blocked";

export type ComposioCatalogToolkit = {
  capabilities?: {
    managedAuth: boolean;
    multiAccount: boolean;
    triggers: boolean;
    /** False for NO_AUTH apps — nothing to connect. Absent means unknown. */
    requiresConnection?: boolean;
  };
  category: string;
  logoUrl?: string;
  name: string;
  policySummary?: { approval: number; draft: number; read: number };
  reviewState: ComposioReviewState;
  slug: string;
};

export type ComposioTriggerRecipe = {
  description: string;
  fields: string[];
  key: string;
  name: string;
  requiresAccount: true;
  toolkit: string;
  triggerSlug: string;
};

export type ComposioTrigger = {
  accountId: string;
  accountLabel: string | null;
  createdAt: string;
  enabled: boolean;
  id: string;
  lastEventAt: string | null;
  recipeKey: string;
  toolkit: string;
};

export type FetchPhase = "loading" | "ready" | "error";

const errorMessages: Record<string, string> = {
  composio_callback: "The app returned to Hermes, but the connection could not be completed.",
  composio_state: "The connection session expired or did not match. Please start again.",
};

type WorkspaceTab = "connected" | "discover" | "automations";

const TAB_ORDER: readonly WorkspaceTab[] = ["connected", "discover", "automations"];

/** A count while it loads is a tonal bar; when the fetch failed it is an honest dash. */
function statValue(phase: FetchPhase, count: number): React.ReactNode {
  if (phase === "ready") return count;
  if (phase === "loading") return <span aria-label="Loading" className="ui-stat-skeleton" role="img" />;
  return <span aria-label="Unavailable">—</span>;
}

async function readError(response: Response): Promise<string> {
  try {
    const payload = await response.json() as { error?: string };
    if (typeof payload.error === "string" && payload.error.length > 0) return payload.error;
  } catch {
    // Non-JSON error body — fall through to the generic message.
  }
  return "Connection request failed.";
}

export function ComposioConnectionsWorkspace({
  initialComposioError,
  initialComposioSuccess,
  personalRuntimeReady,
}: {
  /** connectionError=composio_state | composio_callback from the callback redirect. */
  initialComposioError: string | null;
  /** connectionSuccess=composio from the callback redirect. */
  initialComposioSuccess: boolean;
  personalRuntimeReady: boolean;
}) {
  const [tab, setTab] = useState<WorkspaceTab>("connected");
  const [error, setError] = useState<string | null>(
    initialComposioError ? (errorMessages[initialComposioError] || "The connection did not complete.") : null,
  );

  const [catalog, setCatalog] = useState<ComposioCatalogToolkit[]>([]);
  const [catalogPhase, setCatalogPhase] = useState<FetchPhase>("loading");
  const [catalogDegraded, setCatalogDegraded] = useState(false);
  const [catalogTotal, setCatalogTotal] = useState(0);
  const [catalogSearch, setCatalogSearch] = useState("");
  // Every toolkit seen in ANY catalog response, never cleared. `catalog` holds
  // the current Discover page and is replaced on each search, so the Connected
  // tab cannot read names from it — searching "linkedin" would otherwise blank
  // the name of an already-connected Gmail. This only grows.
  const [knownToolkits, setKnownToolkits] = useState<ComposioCatalogToolkit[]>([]);

  const [accounts, setAccounts] = useState<ComposioAccount[]>([]);
  const [accountsPhase, setAccountsPhase] = useState<FetchPhase>("loading");
  const [pendingAccountId, setPendingAccountId] = useState<string | null>(null);
  const [connectPending, setConnectPending] = useState(false);

  const [drawerToolkit, setDrawerToolkit] = useState<ComposioCatalogToolkit | null>(null);

  const tabRefs = useRef(new Map<WorkspaceTab, HTMLButtonElement>());
  // The row that opened the drawer — the drawer is a controlled Radix Dialog
  // with no Trigger, so focus must be sent back here explicitly on close.
  const drawerReturnFocus = useRef<HTMLElement | null>(null);
  const announced = useRef(false);

  useEffect(() => {
    if (announced.current) return;
    announced.current = true;
    if (initialComposioError) {
      toast.error(errorMessages[initialComposioError] || "The connection did not complete.");
    } else if (initialComposioSuccess) {
      toast.success("App connected.");
    }
  }, [initialComposioError, initialComposioSuccess]);

  // Searching happens on the SERVER, over all ~1,400 toolkits.
  //
  // This used to fetch six pages and filter them on the client, on the premise
  // that "the reviewed catalog is small". Opening the catalog made that premise
  // false and the tab useless: gmail sorts 541st and linkedin 737th, so neither
  // was ever in the 300 rows the client held, and searching for them found
  // nothing. The server orders reviewed toolkits first, so the unsearched view
  // still opens on the apps people actually connect.
  const loadCatalog = useCallback(async (search: string, signal?: AbortSignal) => {
    setCatalogPhase((current) => (current === "ready" ? current : "loading"));
    try {
      const collected: ComposioCatalogToolkit[] = [];
      let degraded = false;
      let total = 0;
      let cursor: string | undefined;
      // Enough pages to browse comfortably; anything past this is reached by
      // typing, which is now a real query rather than a filter over a prefix.
      for (let page = 0; page < 4; page += 1) {
        const params = new URLSearchParams({ limit: "50" });
        if (search !== "") params.set("search", search);
        if (cursor !== undefined) params.set("cursor", cursor);
        const response = await fetch(`/api/personal/composio/catalog?${params.toString()}`, { cache: "no-store", signal });
        if (!response.ok) throw new Error(await readError(response));
        const payload = await response.json() as {
          degraded?: boolean;
          nextCursor?: string;
          toolkits?: ComposioCatalogToolkit[];
          totalMatching?: number;
        };
        collected.push(...(payload.toolkits ?? []));
        degraded = degraded || payload.degraded === true;
        total = payload.totalMatching ?? total;
        if (typeof payload.nextCursor !== "string") break;
        cursor = payload.nextCursor;
      }
      setCatalog(collected);
      setKnownToolkits((current) => {
        const bySlug = new Map(current.map((toolkit) => [toolkit.slug, toolkit]));
        for (const toolkit of collected) bySlug.set(toolkit.slug, toolkit);
        return [...bySlug.values()];
      });
      setCatalogDegraded(degraded);
      setCatalogTotal(total);
      setCatalogPhase("ready");
    } catch (loadError) {
      if (loadError instanceof DOMException && loadError.name === "AbortError") return;
      setCatalogPhase("error");
    }
  }, []);

  const loadAccounts = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/api/personal/composio/accounts", { cache: "no-store", signal });
      if (!response.ok) throw new Error(await readError(response));
      const payload = await response.json() as { accounts?: ComposioAccount[] };
      setAccounts(Array.isArray(payload.accounts) ? payload.accounts : []);
      setAccountsPhase("ready");
    } catch (loadError) {
      if (loadError instanceof DOMException && loadError.name === "AbortError") return;
      // Keep the last known rows on a failed background refresh; only surface
      // the error state when nothing was ever loaded.
      setAccountsPhase((current) => (current === "ready" ? current : "error"));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // Deferred a tick — the house idiom — so hydration sees the same markup
    // the server rendered and first paint is never blocked on fetch.
    const timer = window.setTimeout(() => {
      void loadAccounts(controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [loadAccounts]);

  // The catalog reloads whenever the query changes. Debounced, and the previous
  // request is aborted, so a fast typist gets one result set rather than
  // whichever response happens to land last.
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => { void loadCatalog(catalogSearch.trim(), controller.signal); },
      catalogSearch === "" ? 0 : 220,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [loadCatalog, catalogSearch]);

  const activeAccounts = accounts.filter((account) => account.status !== "revoked");

  /** POST /connect for a toolkit and follow the hosted Connect Link. */
  const connectToolkit = useCallback(async (toolkitSlug: string) => {
    setConnectPending(true);
    setError(null);
    try {
      const response = await fetch("/api/personal/composio/connect", {
        body: JSON.stringify({ toolkit: toolkitSlug }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      if (!response.ok) throw new Error(await readError(response));
      const payload = await response.json() as { redirectUrl?: string };
      if (typeof payload.redirectUrl !== "string") {
        throw new Error("The connection service did not return an authorization link.");
      }
      // Leaves the Hub for the hosted consent screen; the callback route
      // brings the browser back to /connections.
      window.location.assign(payload.redirectUrl);
    } catch (actionError) {
      const message = actionError instanceof Error ? actionError.message : "Connection request failed.";
      setError(message);
      toast.error(message);
      setConnectPending(false);
    }
  }, []);

  const setAccountEnabled = useCallback(async (account: ComposioAccount, enabled: boolean) => {
    setPendingAccountId(account.id);
    setError(null);
    try {
      const response = await fetch(`/api/personal/composio/accounts/${account.id}`, {
        body: JSON.stringify({ action: enabled ? "enable" : "disable" }),
        headers: { "Content-Type": "application/json" },
        method: "PATCH",
      });
      if (!response.ok) throw new Error(await readError(response));
      setAccounts((current) => current.map((row) =>
        row.id === account.id ? { ...row, status: enabled ? "active" : "disabled" } : row,
      ));
      toast.success(`${composioAccountName(account)} turned ${enabled ? "on" : "off"}.`);
    } catch (actionError) {
      const message = actionError instanceof Error ? actionError.message : "Connection request failed.";
      setError(message);
      toast.error(message);
    } finally {
      setPendingAccountId(null);
    }
  }, []);

  const disconnectAccount = useCallback(async (account: ComposioAccount) => {
    setPendingAccountId(account.id);
    setError(null);
    try {
      const response = await fetch(`/api/personal/composio/accounts/${account.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(await readError(response));
      setAccounts((current) => current.filter((row) => row.id !== account.id));
      toast.success(`${composioAccountName(account)} disconnected.`);
    } catch (actionError) {
      const message = actionError instanceof Error ? actionError.message : "Connection request failed.";
      setError(message);
      toast.error(message);
      throw actionError;
    } finally {
      setPendingAccountId(null);
    }
  }, []);

  const openToolkit = useCallback((toolkit: ComposioCatalogToolkit) => {
    drawerReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDrawerToolkit(toolkit);
  }, []);

  const openToolkitBySlug = useCallback((slug: string) => {
    drawerReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const known = knownToolkits.find((toolkit) => toolkit.slug === slug);
    // Catalog unavailable: open with a minimal identity so the drawer still
    // shows the user's accounts rather than doing nothing on click.
    setDrawerToolkit(
      known ?? { category: "", name: toolkitDisplayName(slug), reviewState: "available", slug },
    );
  }, [knownToolkits]);

  function moveTabFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    const currentIndex = TAB_ORDER.indexOf(tab);
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % TAB_ORDER.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex + TAB_ORDER.length - 1) % TAB_ORDER.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TAB_ORDER.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = TAB_ORDER[nextIndex];
    setTab(next);
    tabRefs.current.get(next)?.focus();
  }

  const tabLabel: Record<WorkspaceTab, string> = {
    automations: "Automations",
    connected: activeAccounts.length > 0 ? `Connected · ${activeAccounts.length}` : "Connected",
    discover: "Discover",
  };

  const accountsReady = accountsPhase === "ready";
  const toReconnect = activeAccounts.filter((account) => account.status === "error").length;

  return (
    <>
      {!personalRuntimeReady ? (
        <Note className="connector-status-banner" icon={<SaadMascot decorative size="mini" state="attention" />} tone="accent">
          <strong>Personal Saad is not ready yet</strong>
          <span className="connector-note-copy">Connectors unlock once your runtime is provisioned.</span>
        </Note>
      ) : null}

      {error ? (
        <Note icon={<LockKeyhole aria-hidden="true" size={16} />} role="alert" tone="attention">
          <strong>Connection needs attention</strong>
          <span className="connector-note-copy">{error}</span>
        </Note>
      ) : null}

      <section
        aria-label="App connections"
        className="connector-workspace ui-stack"
        data-gap="lg"
      >
        <div
          aria-busy={accountsPhase === "loading" ? true : undefined}
          aria-label="Connected apps overview"
          className="connector-overview"
          data-state={accountsPhase}
          role="group"
        >
          <StatTiles
            density="compact"
            items={[
              { label: "Connected apps", value: statValue(accountsPhase, new Set(activeAccounts.map((account) => account.toolkit)).size) },
              { label: "Active accounts", value: statValue(accountsPhase, activeAccounts.filter((account) => account.status === "active").length) },
              { label: "Accounts to reconnect", tone: accountsReady && toReconnect > 0 ? "attention" : undefined, value: statValue(accountsPhase, toReconnect) },
            ]}
          />
        </div>
        <div className="ui-toolbar connector-tabs-row">
          <div aria-label="Connections view" className="workspace-filters" onKeyDown={moveTabFocus} role="tablist">
            {TAB_ORDER.map((id) => (
              <button
                aria-controls={`composio-panel-${id}`}
                aria-selected={tab === id}
                data-active={tab === id}
                id={`composio-tab-${id}`}
                key={id}
                onClick={() => setTab(id)}
                ref={(node) => {
                  if (node) tabRefs.current.set(id, node);
                  else tabRefs.current.delete(id);
                }}
                role="tab"
                tabIndex={tab === id ? 0 : -1}
                type="button"
              >
                {tabLabel[id]}
              </button>
            ))}
          </div>
          {tab !== "discover" ? <button className="primary-button" type="button" onClick={() => { setTab("discover"); tabRefs.current.get("discover")?.focus(); }}><Plus size={15} /> Connect an app</button> : null}
        </div>

        <div
          aria-labelledby={`composio-tab-${tab}`}
          id={`composio-panel-${tab}`}
          role="tabpanel"
        >
          {tab === "connected" ? (
            <ComposioConnectedApps
              accounts={activeAccounts}
              busy={pendingAccountId !== null || connectPending}
              catalog={knownToolkits}
              onDisconnect={disconnectAccount}
              onExplore={() => setTab("discover")}
              onOpenToolkit={openToolkitBySlug}
              onReconnect={(account) => void connectToolkit(account.toolkit)}
              onRetry={() => void loadAccounts()}
              onSetEnabled={(account, enabled) => void setAccountEnabled(account, enabled)}
              pendingAccountId={pendingAccountId}
              personalRuntimeReady={personalRuntimeReady}
              phase={accountsPhase}
            />
          ) : null}
          {tab === "discover" ? (
            <ComposioAppDirectory
              degraded={catalogDegraded}
              onOpenToolkit={openToolkit}
              onRetry={() => void loadCatalog(catalogSearch)}
              onSearch={setCatalogSearch}
              phase={catalogPhase}
              search={catalogSearch}
              toolkits={catalog}
              totalMatching={catalogTotal}
            />
          ) : null}
          {tab === "automations" ? (
            <ComposioAutomationList
              onExplore={() => setTab("discover")}
              personalRuntimeReady={personalRuntimeReady}
            />
          ) : null}
        </div>

        <p className="connection-privacy-note">
          <LockKeyhole aria-hidden="true" size={14} /> Connections are isolated to your Personal Runtime and private to you. Disconnect any of them at any time.
        </p>
      </section>

      <ComposioAppDetailDrawer
        accounts={drawerToolkit ? activeAccounts.filter((account) => account.toolkit === drawerToolkit.slug) : []}
        connectPending={connectPending}
        onAddAccount={(slug) => void connectToolkit(slug)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          drawerReturnFocus.current?.focus();
          drawerReturnFocus.current = null;
        }}
        onOpenChange={(open) => { if (!open) setDrawerToolkit(null); }}
        open={drawerToolkit !== null}
        personalRuntimeReady={personalRuntimeReady}
        toolkit={drawerToolkit}
      />
    </>
  );
}
