"use client";

import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowRight,
  Bot,
  BrainCircuit,
  Inbox,
  Check,
  ChevronDown,
  CircleAlert,
  Database,
  Gauge,
  GitBranch,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Network,
  Save,
  Settings2,
  ShieldCheck,
  Sparkles,
  Zap,
  X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition, type ReactNode } from "react";
import { ManagementTabs } from "@/components/management-tabs";
import styles from "./manage-workspace.module.css";
import { BrainBootstrapPanel } from "@/components/brain-bootstrap-panel";
import { CompanyBaseFreshnessCard } from "@/components/company-base-freshness-card";
import { FieldStack, Note, Panel, Pill, SectionHeader, SelectField, TextField, Tile, type PillTone } from "@/components/ui";
import {
  COMPANY_BRAIN_MODEL_IDS,
  type CompanyBrainConfig,
} from "@/lib/hermes/company-brain-config-schema";
import type { CompanyIntegration } from "@/lib/hermes/company-brain-settings";

type Revision = {
  appliedAt: string | null;
  changeSummary: string;
  createdAt: string;
  errorCode: string | null;
  id: string;
  number: number;
  schemaVersion: number;
  status: string;
} | null;

const scopeLabels: Record<string, string> = {
  "contacts:read": "Read contacts",
  "content:read": "Read shared pages",
  "contents:read": "Read repository contents",
  "conversations:read": "Read conversations",
  "issues:read": "Read issues",
  "metadata:read": "Read repository metadata",
  "pull_requests:read": "Read pull requests",
  "users:read": "Read workspace users",
};

const providerDetails = {
  github: { description: "Repositories explicitly granted to the Company Brain.", mark: "GH" },
  intercom: { description: "Customer support conversations through the read-only MCP server.", mark: "I" },
  notion: { description: "Pages and databases explicitly shared with Stack.", mark: "N" },
  remote_mcp: { description: "An approved OAuth-enabled remote MCP server.", mark: "MCP" },
} as const;

const featuredModels = [
  {
    description: "Best default for everyday planning, writing, and operations.",
    id: "openai-codex/gpt-5.6-terra",
    label: "Terra",
    note: "Recommended",
  },
  {
    description: "Stronger for coding, architecture, and difficult technical work.",
    id: "openai-codex/gpt-5.6-sol",
    label: "Sol",
    note: "Deep work",
  },
  {
    description: "A lighter general model for quick, conversational tasks.",
    id: "openai-codex/gpt-5.6-luna",
    label: "Luna",
    note: "Fast",
  },
] as const;

const workModes = [
  // `children` is capped at 2 on today's 2-vCPU runtimes — see
  // DEFAULT_COMPANY_BRAIN_CONFIG. Depth comes from effort and turns, not from
  // running more subagents than the container has cores for.
  { children: 1, effort: "low", label: "Quick", note: "Short tasks and fast replies", turns: 24 },
  { children: 2, effort: "medium", label: "Balanced", note: "The best everyday default", turns: 48 },
  { children: 2, effort: "high", label: "Thorough", note: "Longer, deeper investigations", turns: 80 },
] as const;

const modelLabels = new Map(featuredModels.map((model) => [model.id, model.label]));

function compactModelName(model: string) {
  return modelLabels.get(model as typeof featuredModels[number]["id"])
    || model.replace(/^openai-codex\//, "");
}

function statusTone(status: string): PillTone {
  if (status === "applied" || status === "completed" || status === "connected") return "positive";
  if (status === "queued" || status === "running" || status === "applying") return "info";
  if (status === "needs_auth" || status === "failed" || status === "error") return "attention";
  return "neutral";
}

function statusLabel(status: string) {
  if (status === "applied" || status === "completed" || status === "connected") return "Healthy";
  if (status === "queued" || status === "running" || status === "applying") return "Applying";
  if (status === "needs_auth") return "Needs authorization";
  if (status === "disabled") return "Disabled";
  if (status === "not_configured") return "Not configured";
  return "Needs attention";
}

export function CompanyBrainSettings({
  initialConfig,
  initialIntegrations,
  latestJob,
  modelConnection,
  revision,
  peoplePanel,
  usagePanel,
}: {
  initialConfig: CompanyBrainConfig;
  initialIntegrations: CompanyIntegration[];
  latestJob: { completed_at: string | null; created_at: string; error_code: string | null; id: string; operation: string; status: string } | null;
  modelConnection: { default_model: string | null; display_name: string; provider: string; status: string; updated_at: string } | null;
  revision: Revision;
  peoplePanel?: ReactNode;
  usagePanel?: ReactNode;
}) {
  const router = useRouter();
  const fieldId = useId();
  const [config, setConfig] = useState(initialConfig);
  const integrations = initialIntegrations;
  const [summary, setSummary] = useState("");
  const [message, setMessage] = useState("");
  const [messageIsError, setMessageIsError] = useState(false);
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [tokenProvider, setTokenProvider] = useState<"github" | "notion" | null>(null);
  const [isPending, startTransition] = useTransition();
  const savingRef = useRef(false);
  const connectingRef = useRef(false);
  const tokenTrigger = useRef<HTMLButtonElement | null>(null);

  function openToken(provider: "github" | "notion", trigger: HTMLButtonElement) {
    tokenTrigger.current = trigger;
    setToken("");
    setMessage("");
    setMessageIsError(false);
    setTokenProvider(provider);
  }

  function closeToken() {
    setTokenProvider(null);
    setToken("");
  }

  async function runConnection(
    provider: "github" | "notion" | "intercom",
    action: "status" | "authorize" | "connect_token" | "set_enabled" | "revoke",
    extra: Record<string, unknown> = {},
  ) {
    if (connectingRef.current) return;
    connectingRef.current = true;
    setActiveProvider(provider);
    setMessage("");
    setMessageIsError(false);
    try {
      const response = await fetch(`/api/company-brain/integrations/${provider}/connection`, {
        body: JSON.stringify({ action, ...extra }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const completed = await response.json() as { error?: string; result?: Record<string, unknown> };
      if (!response.ok || !completed.result) throw new Error(completed.error || "Connection request could not complete.");
      const authorizationUrl = completed.result.authorization_url;
      if (action === "authorize") {
        if (typeof authorizationUrl !== "string") throw new Error("The provider did not return an authorization URL.");
        window.location.assign(authorizationUrl);
        return;
      }
      setMessage(`${providerDetails[provider].mark === "GH" ? "GitHub" : provider === "notion" ? "Notion" : "Intercom"} connection updated.`);
      setToken("");
      setTokenProvider(null);
      router.refresh();
    } catch (error) {
      setMessageIsError(true);
      setMessage(error instanceof Error ? error.message : "Connection request failed.");
    } finally {
      connectingRef.current = false;
      setActiveProvider(null);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams(window.location.search);
      const success = params.get("integrationSuccess");
      const callbackError = params.get("integrationError");
      const consumeCallback = () => {
        params.delete("integrationSuccess");
        params.delete("integrationError");
        const query = params.toString();
        window.history.replaceState(window.history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
      };
      if (callbackError) {
        setMessageIsError(true);
        setMessage("The provider callback could not be completed. Start a new connection.");
        consumeCallback();
        return;
      }
      if (!success) return;
      setMessage(`${success === "github" ? "GitHub" : "Notion"} connected to the Company Brain.`);
      router.refresh();
      consumeCallback();
    }, 0);
    return () => window.clearTimeout(timer);
  // The callback is consumed once on mount; the polling helper intentionally uses current state setters.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateSection<K extends keyof CompanyBrainConfig>(
    section: K,
    patch: Partial<CompanyBrainConfig[K]>,
  ) {
    setConfig((current) => ({
      ...current,
      [section]: { ...current[section], ...patch },
    }));
  }

  function queueConfiguration() {
    if (savingRef.current) return;
    savingRef.current = true;
    setMessage("");
    setMessageIsError(false);
    startTransition(async () => {
      try {
        const response = await fetch("/api/company-brain/config", {
          body: JSON.stringify({ config, summary }),
          headers: { "Content-Type": "application/json" },
          method: "PATCH",
        });
        const payload = await response.json() as { error?: string };
        if (!response.ok) throw new Error(payload.error || "Configuration could not be queued.");
        setSummary((current) => current === summary ? "" : current);
        setMessage("Configuration revision queued for the Company Runtime.");
        router.refresh();
      } catch (error) {
        setMessageIsError(true);
        setMessage(error instanceof Error ? `Save could not be confirmed: ${error.message}. Your changes are kept.` : "Save could not be confirmed. Your changes are kept.");
      } finally {
        savingRef.current = false;
      }
    });
  }

  const runtimeStatus = latestJob?.status || revision?.status || "not_configured";
  const hasChanges = JSON.stringify(config) !== JSON.stringify(initialConfig);
  const activeMode = workModes.find((mode) => (
    mode.turns === config.agent.max_turns
    && mode.children === config.delegation.max_concurrent_children
    && mode.effort === config.delegation.reasoning_effort
  ));

  return (
    <div className={`company-settings-stack ${styles.company}`}>
      <section className="company-settings-summary" aria-label="Company Brain status">
        <Tile static raised index={0} leading={<BrainCircuit aria-hidden="true" size={18} />} leadingTone="accent" title="Stack shared runtime" description="Company Brain" trailing={<Pill tone={statusTone(runtimeStatus)} dot>{statusLabel(runtimeStatus)}</Pill>} />
        <Tile static raised index={1} leading={<Bot aria-hidden="true" size={18} />} leadingTone="accent" title={compactModelName(config.model.default)} description="Selected model" trailing={<Pill tone={statusTone(modelConnection?.status || "needs_auth")} dot>{statusLabel(modelConnection?.status || "needs_auth")}</Pill>} />
        <Tile static raised index={2} leading={<Database aria-hidden="true" size={18} />} leadingTone="accent" title={revision ? `Revision ${revision.number}` : "Default policy"} description="Configuration" trailing={<Pill tone={revision ? statusTone(revision.status) : "neutral"} dot>{revision ? statusLabel(revision.status) : "Not applied"}</Pill>} />
      </section>

      <ManagementTabs label="Company settings sections" sections={[
        { id: "behavior", label: "Model & behavior", content: <div className={styles.stack}>      <Panel className="company-settings-panel company-primary-panel">
        <SectionHeader title="Choose how Saad thinks" hint="Choose the default model for shared company work." actions={<Sparkles aria-hidden="true" size={18} className="faint" />} style={{ margin: 0 }} />
        <div className="company-model-grid">
          {featuredModels.map((model) => (
            <button
              className="company-model-option"
              aria-pressed={config.model.default === model.id}
              data-active={config.model.default === model.id}
              key={model.id}
              onClick={() => updateSection("model", { default: model.id })}
              type="button"
            >
              <span className="company-model-mark">{model.label.slice(0, 1)}</span>
              <span><strong>{model.label}</strong><small>{model.description}</small></span>
              <em>{model.note}</em>
              {config.model.default === model.id ? <Check aria-label="Selected" size={15} /> : null}
            </button>
          ))}
        </div>
        <Note tone="positive" icon={<ShieldCheck aria-hidden="true" />}>
          <strong>Safe model switching</strong> · Confirmed by the live Codex catalog.
        </Note>
      </Panel>

      <Panel className="company-settings-panel company-primary-panel">
        <SectionHeader title="Choose a work style" hint="Balance response speed with the depth of investigation." actions={<Gauge aria-hidden="true" size={18} className="faint" />} style={{ margin: 0 }} />
        <div className="company-mode-grid">
          {workModes.map((mode, index) => (
            <button
              className="company-mode-option"
              aria-pressed={activeMode?.label === mode.label}
              data-active={activeMode?.label === mode.label}
              key={mode.label}
              onClick={() => {
                updateSection("agent", { max_turns: mode.turns });
                updateSection("delegation", {
                  max_concurrent_children: mode.children,
                  reasoning_effort: mode.effort,
                });
              }}
              type="button"
            >
              {index === 0 ? <Zap aria-hidden="true" size={17} /> : index === 1 ? <Gauge aria-hidden="true" size={17} /> : <BrainCircuit aria-hidden="true" size={17} />}
              <span><strong>{mode.label}</strong><small>{mode.note}</small></span>
              {activeMode?.label === mode.label ? <Check aria-label="Selected" size={15} /> : null}
            </button>
          ))}
        </div>
      </Panel>

</div> },
        { id: "sources", label: "Data sources", content:       <Panel className="company-settings-panel">
        <SectionHeader title="Connections" hint="Credentials stay in the company runtime, outside agent context." actions={<Network aria-hidden="true" size={18} className="faint" />} style={{ margin: 0 }} />
        <div className="company-integration-grid">
          {integrations.filter((integration) => integration.provider !== "remote_mcp").map((integration) => {
            const detail = providerDetails[integration.provider];
            return (
              <article className="company-integration-card" key={integration.provider}>
                <div className="connection-logo">{integration.provider === "github" ? <GitBranch aria-hidden="true" size={19} /> : detail.mark}</div>
                <div className="company-integration-heading">
                  <strong>{integration.displayName}</strong>
                  <Pill tone={statusTone(integration.status)} dot data-state={integration.status}>{statusLabel(integration.status)}</Pill>
                </div>
                <p>{detail.description}</p>
                <div className="company-scope-list">
                  {integration.scopes.length ? integration.scopes.map((scope) => <span key={scope}><Check aria-hidden="true" size={11} />{scopeLabels[scope] || scope}</span>) : <span>No scopes granted</span>}
                </div>
                <div className="company-integration-actions">
                  {integration.status === "connected" && integration.enabled ? <>
                    <button className="soft-button" disabled={Boolean(activeProvider)} onClick={() => void runConnection(integration.provider as "github" | "notion" | "intercom", "status")} type="button">Check</button>
                    <button className="soft-button" disabled={Boolean(activeProvider)} onClick={() => void runConnection(integration.provider as "github" | "notion" | "intercom", "set_enabled", { enabled: false })} type="button">Disable</button>
                    {integration.provider !== "intercom" ? <button className="text-button danger" disabled={Boolean(activeProvider)} onClick={() => void runConnection(integration.provider as "github" | "notion", "revoke")} type="button">Disconnect</button> : null}
                  </> : integration.status === "disabled" ?
                    <button className="secondary-button" disabled={Boolean(activeProvider)} onClick={() => void runConnection(integration.provider as "github" | "notion" | "intercom", "set_enabled", { enabled: true })} type="button">Enable</button>
                    : integration.provider === "github" ?
                      <button className="secondary-button" disabled={Boolean(activeProvider)} onClick={(event) => openToken("github", event.currentTarget)} type="button">Connect GitHub</button>
                      : integration.provider === "notion" ? <>
                        <button className="secondary-button" disabled={Boolean(activeProvider)} onClick={() => void runConnection("notion", "authorize")} type="button">Connect Notion</button>
                        <button className="ghost-button" disabled={Boolean(activeProvider)} onClick={(event) => openToken("notion", event.currentTarget)} type="button">Use token</button>
                      </> :
                        <button className="secondary-button" disabled={Boolean(activeProvider)} onClick={() => void runConnection("intercom", "status")} type="button">Check runtime</button>}
                  {activeProvider === integration.provider ? <LoaderCircle aria-label="Working" className="spin" size={15} /> : null}
                </div>
              </article>
            );
          })}
        </div>
      </Panel>

 },
        { id: "knowledge", label: "Knowledge", content: <div className={styles.stack}>
          <div className="company-knowledge-row">
            <CompanyBaseFreshnessCard />
            <Tile href="/learning" raised leading={<Inbox aria-hidden="true" size={18} />} leadingTone="accent" title="Review inbox" description="Approve what becomes shared knowledge" trailing={<ArrowRight aria-hidden="true" size={15} />} />
          </div>
          <BrainBootstrapPanel integrations={integrations} />
        </div> },
        { id: "policy", label: "Memory & safety", content:       <section className="company-policy-grid">
        <Panel as="article" className="company-settings-panel">
          <SectionHeader title="Memory and context" hint="Company continuity shared by every employee." actions={<Database size={17} className="faint" aria-hidden="true" />} style={{ margin: 0 }} />
          <div className="company-toggle-list">
            <label><span><strong>Company memory</strong><small>Use curated shared memory</small></span><input checked={config.memory.enabled} onChange={(event) => updateSection("memory", { enabled: event.target.checked })} type="checkbox" /></label>
            <label><span><strong>Context compression</strong><small>Compress long working context</small></span><input checked={config.memory.compression_enabled} onChange={(event) => updateSection("memory", { compression_enabled: event.target.checked })} type="checkbox" /></label>
          </div>
        </Panel>
        <Panel as="article" className="company-settings-panel">
          <SectionHeader title="Safety policy" hint="Security controls enforced again by the Runtime Worker." actions={<ShieldCheck size={17} className="faint" aria-hidden="true" />} style={{ margin: 0 }} />
          <div className="company-toggle-list">
            <label><span><strong>Redact secrets</strong><small>Locked by Stack policy</small></span><input checked disabled type="checkbox" /></label>
            <label><span><strong>Checkpoints</strong><small>Snapshot before consequential changes</small></span><input checked={config.safety.checkpoints_enabled} onChange={(event) => updateSection("safety", { checkpoints_enabled: event.target.checked })} type="checkbox" /></label>
            <label><span><strong>Allow private URLs</strong><small>Keep off unless internal access is required</small></span><input checked={config.safety.allow_private_urls} onChange={(event) => updateSection("safety", { allow_private_urls: event.target.checked })} type="checkbox" /></label>
          </div>
        </Panel>
      </section>

 },
        ...(peoplePanel ? [{ id: "people", label: "People & access", content: peoplePanel }] : []),
        ...(usagePanel ? [{ id: "usage", label: "Usage", content: usagePanel }] : []),
        { id: "advanced", label: "Advanced", content:       <details className="panel company-advanced-settings" open>
        <summary>
          <span><Settings2 aria-hidden="true" size={17} /><span><strong>Advanced settings</strong><small>Runtime limits and expert controls</small></span></span>
          <ChevronDown aria-hidden="true" size={17} />
        </summary>
        <div className="company-advanced-body">
          <div className={styles.formGrid}>
            <FieldStack label="Model version" help="Use a listed version; free-text model IDs are blocked." htmlFor={`${fieldId}-f1`}>
              <SelectField id={`${fieldId}-f1`} value={config.model.default} onChange={(event) => updateSection("model", { default: event.target.value })}>
                {COMPANY_BRAIN_MODEL_IDS.map((model) => <option key={model} value={model}>{model === "gpt-5.4" ? "gpt-5.4 (legacy)" : model.replace("openai-codex/", "")}</option>)}
              </SelectField>
            </FieldStack>
            <FieldStack label="Context capacity" help="Maximum working context before compression." htmlFor={`${fieldId}-f2`}>
              <TextField id={`${fieldId}-f2`} min={4096} max={2_000_000} type="number" value={config.model.context_length} onChange={(event) => updateSection("model", { context_length: Number(event.target.value) })} />
            </FieldStack>
            <FieldStack label="Service tier" help="Controls provider scheduling and cost behavior." htmlFor={`${fieldId}-f3`}>
              <SelectField id={`${fieldId}-f3`} value={config.agent.service_tier} onChange={(event) => updateSection("agent", { service_tier: event.target.value as CompanyBrainConfig["agent"]["service_tier"] })}>
                <option value="default">Standard</option><option value="flex">Flexible</option><option value="priority">Priority</option>
              </SelectField>
            </FieldStack>
            <FieldStack label="Maximum reasoning steps" help="Higher values allow longer autonomous tasks." htmlFor={`${fieldId}-f4`}>
              <TextField id={`${fieldId}-f4`} min={1} max={200} type="number" value={config.agent.max_turns} onChange={(event) => updateSection("agent", { max_turns: Number(event.target.value) })} />
            </FieldStack>
            <FieldStack label="Parallel helpers" help="Maximum 3 child agents at once." htmlFor={`${fieldId}-f5`}>
              <TextField id={`${fieldId}-f5`} min={1} max={3} type="number" value={config.delegation.max_concurrent_children} onChange={(event) => updateSection("delegation", { max_concurrent_children: Number(event.target.value) })} />
            </FieldStack>
            <FieldStack label="Helper depth" help="Reasoning effort used by delegated agents." htmlFor={`${fieldId}-f6`}>
              <SelectField id={`${fieldId}-f6`} value={config.delegation.reasoning_effort} onChange={(event) => updateSection("delegation", { reasoning_effort: event.target.value as CompanyBrainConfig["delegation"]["reasoning_effort"] })}>
                <option value="low">Light</option><option value="medium">Balanced</option><option value="high">Deep</option>
              </SelectField>
            </FieldStack>
            <FieldStack label="Terminal environment" help="Where terminal commands are executed." htmlFor={`${fieldId}-f7`}>
              <SelectField id={`${fieldId}-f7`} value={config.runtime.terminal_backend} onChange={(event) => updateSection("runtime", { terminal_backend: event.target.value as CompanyBrainConfig["runtime"]["terminal_backend"] })}>
                <option value="local">Local runtime</option><option value="docker">Docker</option><option value="modal">Modal</option><option value="daytona">Daytona</option>
              </SelectField>
            </FieldStack>
            <FieldStack label="Command timeout" help="Seconds before a terminal command is stopped." htmlFor={`${fieldId}-f8`}>
              <TextField id={`${fieldId}-f8`} min={5} max={900} type="number" value={config.runtime.terminal_timeout_seconds} onChange={(event) => updateSection("runtime", { terminal_timeout_seconds: Number(event.target.value) })} />
            </FieldStack>
            <FieldStack label="Maximum tool output" help="Bytes retained from a single tool call." htmlFor={`${fieldId}-f9`}>
              <TextField id={`${fieldId}-f9`} min={16_384} max={5_000_000} type="number" value={config.runtime.tool_output_max_bytes} onChange={(event) => updateSection("runtime", { tool_output_max_bytes: Number(event.target.value) })} />
            </FieldStack>
            <FieldStack label="Modal image" help="Only used when Modal is selected." htmlFor={`${fieldId}-f10`}>
              <TextField id={`${fieldId}-f10`} disabled={config.runtime.terminal_backend !== "modal"} placeholder="debian:bookworm" value={config.runtime.modal_image} onChange={(event) => updateSection("runtime", { modal_image: event.target.value })} />
            </FieldStack>
            <FieldStack label="Enabled tools" help="Comma-separated internal tool groups." htmlFor={`${fieldId}-f11`}>
              <TextField id={`${fieldId}-f11`} value={config.runtime.toolsets.join(", ")} onChange={(event) => updateSection("runtime", { toolsets: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })} />
            </FieldStack>
            <FieldStack label="Fallback providers" help="Leave empty unless a second provider is configured." htmlFor={`${fieldId}-f12`}>
              <TextField id={`${fieldId}-f12`} value={config.model.fallback_providers.join(", ")} onChange={(event) => updateSection("model", { fallback_providers: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })} />
            </FieldStack>
            <FieldStack label="Compression trigger" help="Share of context used before compression starts." htmlFor={`${fieldId}-f13`}>
              <TextField id={`${fieldId}-f13`} min={0.5} max={0.95} step={0.01} type="number" value={config.memory.compression_threshold} onChange={(event) => updateSection("memory", { compression_threshold: Number(event.target.value) })} />
            </FieldStack>
            <FieldStack label="Recent messages protected" help="Messages preserved verbatim during compression." htmlFor={`${fieldId}-f14`}>
              <TextField id={`${fieldId}-f14`} min={1} max={50} type="number" value={config.memory.protect_last_n} onChange={(event) => updateSection("memory", { protect_last_n: Number(event.target.value) })} />
            </FieldStack>
            <FieldStack label="Approval behavior" help="When Saad pauses before consequential actions." htmlFor={`${fieldId}-f15`}>
              <SelectField id={`${fieldId}-f15`} value={config.safety.approval_mode} onChange={(event) => updateSection("safety", { approval_mode: event.target.value as CompanyBrainConfig["safety"]["approval_mode"] })}>
                <option value="manual">Ask when needed</option><option value="always">Always ask</option><option value="off">Use policy only</option>
              </SelectField>
            </FieldStack>
          </div>
        </div>
      </details>

 },
      ]} />

      <Panel className={`company-apply-panel ${hasChanges ? styles.stickyApply : ""}`}>
        <div className="company-apply-copy" data-state={hasChanges ? "ready" : revision ? "current" : "first"}>
          <LockKeyhole aria-hidden="true" size={18} />
          <span>
            <strong>{hasChanges ? "Changes are ready to apply" : revision ? "Company Brain is up to date" : "Create the first managed configuration"}</strong>
            <small>Current settings stay live until validation passes.</small>
          </span>
        </div>
        <TextField aria-label="Change note" maxLength={240} placeholder="Optional note, e.g. Switch to Terra" value={summary} onChange={(event) => setSummary(event.target.value)} />
        <button className="primary-button" disabled={isPending || (!hasChanges && Boolean(revision))} onClick={queueConfiguration} type="button">
          {isPending ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : <Save aria-hidden="true" size={14} />}
          Apply changes
        </button>
      </Panel>
      <div className={messageIsError ? "company-settings-message error" : "company-settings-message"} role={messageIsError ? "alert" : "status"}>
        {message ? (messageIsError ? <CircleAlert aria-hidden="true" size={14} /> : <Check aria-hidden="true" size={14} />) : null}{message}
      </div>
      <Dialog.Root open={tokenProvider !== null} onOpenChange={(open) => { if (!open) closeToken(); }}>
        <Dialog.Portal>
        <Dialog.Overlay className="company-modal-backdrop" />
        <Dialog.Content className="company-connection-modal" style={{ position: "fixed", zIndex: 81, top: "50%", left: "50%", transform: "translate(-50%, -50%)", width: "min(480px, calc(100vw - 32px))", maxHeight: "calc(100dvh - 32px)", overflowY: "auto" }} onCloseAutoFocus={(event) => { event.preventDefault(); tokenTrigger.current?.focus(); }}>
          <Dialog.Close asChild><button aria-label="Close" className="company-modal-close" type="button"><X size={18} /></button></Dialog.Close>
          <span className="company-modal-icon"><KeyRound size={20} /></span>
          <Dialog.Title>Connect {tokenProvider === "github" ? "GitHub" : "Notion"}</Dialog.Title>
          <Dialog.Description>{tokenProvider === "github" ? "Use a fine-grained PAT limited to the repositories and read permissions Company Brain needs." : "Use a Notion personal access token with the Notion API capability."}</Dialog.Description>
          <label><span>Access token</span><input autoComplete="off" autoFocus onChange={(event) => setToken(event.target.value)} placeholder={tokenProvider === "github" ? "github_pat_…" : "ntn_…"} type="password" value={token} /></label>
          <small>Written to the company runtime, then dropped from the job record.</small>
          {messageIsError && message ? <p className="company-settings-message error" role="alert">{message}</p> : null}
          <div className="company-modal-actions">
            <Dialog.Close asChild><button className="soft-button" type="button">Cancel</button></Dialog.Close>
            {tokenProvider === "github" ? <button className="ghost-button" disabled={Boolean(activeProvider)} onClick={() => void runConnection("github", "authorize")} type="button">Use OAuth App</button> : null}
            <button className="primary-button" disabled={token.length < 20 || Boolean(activeProvider)} onClick={() => { if (tokenProvider) void runConnection(tokenProvider, "connect_token", { token }); }} type="button">{activeProvider ? <LoaderCircle className="spin" size={14} /> : null} Connect</button>
          </div>
        </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
