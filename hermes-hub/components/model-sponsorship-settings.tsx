"use client";

import { Building2, Check, ChevronDown, KeyRound, LoaderCircle, LockKeyhole, Send, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { MODEL_CATALOG, isValidModelId, type CatalogProvider } from "@/lib/hermes/model-catalog";
import { AnthropicLogo, DeepSeekLogo, GeminiLogo, OpenAILogo, OpenRouterLogo } from "@/components/brand-logos";
import { ModelUsageStrip } from "@/components/model-usage-strip";
import { Inline, Note, Panel, Pill, SectionHeader, Stack, TextField } from "@/components/ui";
import styles from "./manage-workspace.module.css";

type WorkspaceMode = "company" | "personal";
type ModelSource = "company" | "personal";

type Preference = {
  modelSource: ModelSource;
  personalConnectionId: string | null;
  workspaceMode: WorkspaceMode;
};

type PersonalConnection = {
  accountHint: string | null;
  defaultModel: string | null;
  id: string;
  provider: string;
};

type ProviderId = "hawala" | CatalogProvider["id"];

const PROVIDER_LOGOS: Record<ProviderId, ReactNode> = {
  hawala: <Building2 size={16} />,
  deepseek: <DeepSeekLogo size={16} />,
  openai: <OpenAILogo size={16} />,
  anthropic: <AnthropicLogo size={16} />,
  google: <GeminiLogo size={16} />,
  openrouter: <OpenRouterLogo size={16} />,
};

const CUSTOM = "__custom__";

/** Minimal select with arbitrary row content — native <select> can't show logos. */
function Dropdown({
  ariaLabel,
  disabled,
  items,
  onSelect,
  selectedId,
  value,
}: {
  ariaLabel: string;
  disabled?: boolean;
  items: { id: string; label: ReactNode; detail?: string }[];
  onSelect: (id: string) => void;
  selectedId?: string;
  value: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className={styles.picker} ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className={styles.pickerButton}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        type="button"
      >
        <span className={styles.pickerValue}>{value}</span>
        <ChevronDown aria-hidden="true" className={styles.pickerChevron} data-open={open} size={15} />
      </button>
      {open ? (
        <div className={styles.pickerMenu} role="listbox">
          {items.map((item) => (
            <button
              aria-selected={item.id === selectedId}
              className={styles.pickerItem}
              key={item.id}
              onClick={() => { setOpen(false); onSelect(item.id); }}
              role="option"
              type="button"
            >
              <span className={styles.pickerValue}>{item.label}</span>
              {item.detail ? <small>{item.detail}</small> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function ModelSponsorshipSettings({
  companyModel,
  initialPreferences,
  personalConnections,
  policy,
}: {
  companyModel: { defaultModel: string | null; displayName: string; provider: string; status: string } | null;
  initialPreferences: Preference[];
  personalConnections: PersonalConnection[];
  policy: {
    companyWorkspacePersonalOverride: boolean;
    personalWorkspaceCompanySponsorship: boolean;
    personalWorkspacePersonalOverride: boolean;
  };
}) {
  const [preferences, setPreferences] = useState(() => new Map(initialPreferences.map((item) => [item.workspaceMode, item])));
  const [connections, setConnections] = useState(personalConnections);
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState<"info" | "error">("info");
  const [token, setToken] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [customOpen, setCustomOpen] = useState(false);
  const [candidateModel, setCandidateModel] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  // null while we ask. Bring-your-own-key needs the credential broker; when it
  // isn't configured we must not render a field that would swallow a pasted
  // secret and then 503 — a credential-custody product cannot ask for a key it
  // has nowhere to put.
  const [byokAvailable, setByokAvailable] = useState<boolean | null>(null);
  const [byokChecked, setByokChecked] = useState(false);
  // Providers the gateway actually routes through today (openai/openrouter).
  // Keys for the rest are held under real custody but stay stored-but-unrouted,
  // and requests fall back to company sponsorship — stored-but-unused must
  // never present as stored-and-routing.
  const [routingProviders, setRoutingProviders] = useState<Set<string>>(new Set());

  const personalPreference = preferences.get("personal");
  const connectionById = useMemo(() => new Map(connections.map((item) => [item.id, item])), [connections]);
  const activeConnection = personalPreference?.modelSource === "personal" && personalPreference.personalConnectionId
    ? connectionById.get(personalPreference.personalConnectionId) ?? null
    : null;

  // The page opens on whatever is actually selected today.
  const [providerId, setProviderId] = useState<ProviderId>(() => {
    if (activeConnection && MODEL_CATALOG.some((provider) => provider.id === activeConnection.provider)) {
      return activeConnection.provider as ProviderId;
    }
    return "hawala";
  });
  const catalogProvider = MODEL_CATALOG.find((provider) => provider.id === providerId) ?? null;
  const providerConnection = catalogProvider
    ? connections.find((connection) => connection.provider === catalogProvider.id) ?? null
    : null;

  const companyActive = (personalPreference?.modelSource ?? "company") === "company";
  const companyModelId = companyModel?.defaultModel ?? null;

  const selectedModelId = providerId === "hawala"
    ? (companyModelId ?? "Managed")
    : providerConnection
      ? (candidateModel ?? providerConnection.defaultModel ?? catalogProvider?.models[0]?.id ?? "")
      : (candidateModel ?? catalogProvider?.models[0]?.id ?? "");

  function ensureByokChecked() {
    if (byokChecked) return;
    setByokChecked(true);
    fetch("/api/model-connections", { cache: "no-store" })
      .then((response) => response.json())
      .then((body: { available?: boolean; routingProviders?: unknown }) => {
        setByokAvailable(Boolean(body.available));
        setRoutingProviders(new Set(
          Array.isArray(body.routingProviders)
            ? body.routingProviders.filter((item): item is string => typeof item === "string")
            : [],
        ));
      })
      .catch(() => setByokAvailable(false));
  }

  /** What actually happens to requests once this provider's key is saved. */
  function routingNote(provider: string): string {
    return routingProviders.has(provider)
      ? "Your key pays for these requests."
      : "Personal routing hasn't shipped for this provider yet — Saad keeps running on the Stack gateway until it does.";
  }

  function note(text: string, tone: "info" | "error" = "info") {
    setMessageTone(tone);
    setMessage(text);
  }

  async function patchPreference(modelSource: ModelSource, personalConnectionId: string | null) {
    const response = await fetch("/api/model-preferences", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelSource, personalConnectionId, workspaceMode: "personal" satisfies WorkspaceMode }),
    });
    if (!response.ok) throw new Error("Not allowed under the current Stack policy.");
    setPreferences((current) => {
      const next = new Map(current);
      next.set("personal", { modelSource, personalConnectionId, workspaceMode: "personal" });
      return next;
    });
  }

  function pickProvider(id: string) {
    setProviderId(id as ProviderId);
    setToken("");
    setCandidateModel(null);
    setCustomOpen(false);
    setCustomModel("");
    setMessage("");
    if (id === "hawala") {
      if (!companyActive) {
        startTransition(async () => {
          try {
            await patchPreference("company", null);
            note("Back on the Stack gateway.");
          } catch (error) {
            note(error instanceof Error ? error.message : "Could not switch.", "error");
          }
        });
      }
    } else {
      ensureByokChecked();
    }
  }

  function applyPersonalModel(connection: PersonalConnection, modelId: string) {
    if (!policy.personalWorkspacePersonalOverride) return;
    startTransition(async () => {
      try {
        if (connection.defaultModel !== modelId) {
          const response = await fetch("/api/model-connections", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ connectionId: connection.id, defaultModel: modelId }),
          });
          const payload = await response.json().catch(() => undefined) as { connection?: PersonalConnection; error?: string } | undefined;
          if (!response.ok || !payload?.connection) throw new Error(payload?.error || "Could not update the model.");
          setConnections((current) => current.map((item) => (item.id === connection.id ? payload.connection! : item)));
        }
        await patchPreference("personal", connection.id);
        note(`${modelId} saved. ${routingNote(connection.provider)}`);
      } catch (error) {
        note(error instanceof Error ? error.message : "Could not select the model.", "error");
      }
    });
  }

  function pickModel(id: string) {
    if (id === CUSTOM) {
      setCustomOpen(true);
      return;
    }
    setCustomOpen(false);
    if (providerId === "hawala") return; // single managed option
    if (providerConnection) {
      setCandidateModel(id);
      applyPersonalModel(providerConnection, id);
    } else {
      setCandidateModel(id);
    }
  }

  function applyCustomModel() {
    const model = customModel.trim();
    if (!isValidModelId(model)) {
      note("That doesn't look like a model id.", "error");
      return;
    }
    setCustomOpen(false);
    setCustomModel("");
    pickModel(model);
    if (!providerConnection) setCandidateModel(model);
  }

  function connectProvider(provider: CatalogProvider) {
    const model = candidateModel ?? provider.models[0]?.id ?? "";
    const credential = token.trim();
    if (credential.length < 20 || !model) return;
    setToken("");
    startTransition(async () => {
      try {
        const response = await fetch("/api/model-connections", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: provider.id, token: credential, defaultModel: model }),
        });
        const payload = await response.json().catch(() => undefined) as { connection?: PersonalConnection; error?: string } | undefined;
        if (!response.ok || !payload?.connection) throw new Error(payload?.error || "The provider could not be connected.");
        setConnections((current) => [...current.filter((item) => item.id !== payload.connection!.id), payload.connection!]);
        await patchPreference("personal", payload.connection.id);
        note(`${provider.label} connected · ${model} saved. ${routingNote(provider.id)}`);
      } catch (error) {
        note(error instanceof Error ? error.message : "The provider could not be connected.", "error");
      }
    });
  }

  const providerItems = [
    { id: "hawala", label: <><span className={styles.pickerLogo}><Building2 size={16} /></span> Stack</>, detail: "Included" },
    ...MODEL_CATALOG.map((provider) => ({
      id: provider.id,
      label: <><span className={styles.pickerLogo}>{PROVIDER_LOGOS[provider.id]}</span> {provider.label}</>,
      detail: connections.some((connection) => connection.provider === provider.id) ? "Connected" : undefined,
    })),
  ];

  const modelItems = providerId === "hawala"
    ? [{ id: companyModelId ?? "managed", label: <>{companyModelId ?? "Managed routing"}</>, detail: "Included" }]
    : [
        ...(catalogProvider?.models ?? []).map((model) => ({
          id: model.id,
          label: <>{model.label}</>,
          detail: model.id,
        })),
        { id: CUSTOM, label: <>Custom model id…</> },
      ];

  const providerLabel = providerId === "hawala" ? "Stack" : catalogProvider?.label ?? providerId;

  return (
    <Panel className="model-picker">
      <Stack>
      <SectionHeader
        title="How Saad thinks"
        hint="Pick a provider and a model."
        actions={<Pill tone="positive" size="lg"><LockKeyhole size={13} /> Keys stay in the credential broker</Pill>}
        style={{ margin: 0 }}
      />

      <div className={styles.pickerRow}>
        <Dropdown
          ariaLabel="AI provider"
          disabled={isPending}
          items={providerItems}
          onSelect={pickProvider}
          selectedId={providerId}
          value={<><span className={styles.pickerLogo}>{PROVIDER_LOGOS[providerId]}</span> {providerLabel}</>}
        />
        <Dropdown
          ariaLabel="Model"
          disabled={isPending || (providerId !== "hawala" && Boolean(providerConnection) && !policy.personalWorkspacePersonalOverride)}
          items={modelItems}
          onSelect={pickModel}
          selectedId={selectedModelId}
          value={<>{selectedModelId}{providerId !== "hawala" && providerConnection && selectedModelId === providerConnection.defaultModel && activeConnection?.id === providerConnection.id ? <Check className={styles.pickerCheck} size={14} /> : null}</>}
        />
      </div>

      {customOpen && providerId !== "hawala" ? (
        <Inline>
          <TextField
            aria-label="Custom model id"
            autoFocus
            className="ui-toolbar-grow"
            disabled={isPending}
            onChange={(event) => setCustomModel(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") applyCustomModel(); }}
            placeholder="Model id, e.g. a newer release"
            value={customModel}
            wrapperProps={{ style: { flex: "1 1 240px" } }}
          />
          <button className="soft-button" disabled={isPending || !customModel.trim()} onClick={applyCustomModel} type="button">Use</button>
        </Inline>
      ) : null}

      {providerId === "hawala" ? (
        <p className="small faint" style={{ margin: 0 }}>Included with your workspace — billing, keys, and failover handled by Stack.</p>
      ) : providerConnection ? (
        <p className="small faint" style={{ margin: 0 }}>
          Connected{providerConnection.accountHint ? ` · ${providerConnection.accountHint}` : ""} — pick a model above, it saves instantly.
        </p>
      ) : byokAvailable === false ? (
        <Note icon={<LockKeyhole aria-hidden="true" />}>
          <strong>Bring-your-own-key isn&apos;t enabled on this deployment yet.</strong> Your key would have nowhere safe to live, so we don&apos;t ask for it.
        </Note>
      ) : (
        <div className={`ui-field ${styles.keyField}`}>
          <KeyRound aria-hidden="true" size={15} />
          <input
            aria-label={`${providerLabel} API key`}
            autoComplete="off"
            disabled={isPending || byokAvailable === null}
            onChange={(event) => setToken(event.target.value)}
            placeholder={catalogProvider?.keyHint ?? "API key"}
            type="password"
            value={token}
          />
          <button
            aria-label="Connect securely"
            disabled={isPending || byokAvailable === null || token.trim().length < 20 || !catalogProvider}
            onClick={() => catalogProvider && connectProvider(catalogProvider)}
            type="button"
          >
            {isPending ? <LoaderCircle className="spin" size={15} /> : <Send size={15} />}
          </button>
        </div>
      )}

      <div aria-live="polite" className={styles.pickerNote} data-tone={messageTone}>
        {isPending
          ? <><LoaderCircle className="spin" size={14} /> Saving…</>
          : <><Sparkles size={14} /> {message || "Change it any time. Agents inherit it."}</>}
      </div>

      {/* Org-level sponsored spend, under the picker that decides who pays.
          Personal BYO usage is excluded, so company views stay honest. */}
      <ModelUsageStrip scope="company" />
      </Stack>
    </Panel>
  );
}
