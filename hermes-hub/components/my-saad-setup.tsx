"use client";

import "../app/styles/saad-onboarding.css";
import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "./workspace-experience.module.css";
import {
  ArrowLeft,
  ArrowRight,
  BrainCircuit,
  Check,
  Compass,
  LoaderCircle,
  LockKeyhole,
  PenLine,
  Plug,
  Sparkles,
} from "lucide-react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { FormEvent, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { GoogleLogo, SlackLogo } from "@/components/brand-logos";
import { CelebrationInterstitial } from "@/components/celebration";
import { SaadMascot } from "@/components/saad-mascot";
import { FieldStack, KeyValueList, Note, Panel, Pill, StatusDot, TextAreaField, TextField, Tile, TileList } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import {
  PERSONAL_TOOL_PROVIDERS,
  personalToolLabel,
  type PersonalToolId,
} from "@/lib/hermes/personal-tools";

type StartMode = "fresh" | "hawala";

type RuntimeState = {
  attemptCount: number;
  errorCode: string | null;
  failureDetail: string | null;
  provisioningStatus: string | null;
  requestedTools: PersonalToolId[];
  status: string;
};

// The worker classifies each failure (see classify_provisioning_failure in
// hermes_runtime_worker.py). Anything unmapped falls through to the generic line
// rather than showing a raw code.
const FAILURE_REASONS: Record<string, string> = {
  company_base_missing: "The Stack company snapshot is not installed on this host.",
  compose_overlay_missing: "The Stack compose overlay is missing on this host.",
  container_missing: "The container was never created.",
  container_unhealthy: "The container stopped while starting up.",
  deployment_identity_conflict: "An existing deployment does not match this request.",
  google_oauth_client_invalid: "The Google OAuth client is not a valid web credential.",
  google_oauth_client_missing: "The Google OAuth client file is missing on this host.",
  health_timeout: "The container never reported healthy.",
  port_in_use: "The assigned loopback port was already taken.",
  port_pool_exhausted: "This host has no free runtime ports left.",
  provisioner_bad_output: "The provisioner returned output we could not read.",
  provisioner_timeout: "Provisioning ran past its time budget.",
  provisioning_api_failed: "The provisioning API rejected the request.",
  runtime_path_unsafe: "The runtime directory permissions are unsafe.",
  runtime_source_missing: "A required runtime file is missing on this host.",
  worker_auth_failed: "The runtime worker could not authenticate.",
};

// Retrying cannot clear these — they need someone on the host.
const NEEDS_AN_ADMIN = new Set([
  "company_base_missing",
  "compose_overlay_missing",
  "google_oauth_client_invalid",
  "google_oauth_client_missing",
  "runtime_path_unsafe",
  "runtime_source_missing",
  "worker_auth_failed",
]);

const STEPS = [
  { title: "Your agent", caption: "Starting point and direction" },
  { title: "Your tools", caption: "What Saad can reach" },
  { title: "Review & create", caption: "Confirm and provision" },
] as const;

const PROVIDER_LOGOS = {
  google_workspace: GoogleLogo,
  slack: SlackLogo,
} as const;

function formatToolList(tools: PersonalToolId[]) {
  const labels = tools.map(personalToolLabel);
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

export function MySaadSetup({ runtime }: { runtime: RuntimeState | null }) {
  const router = useRouter();
  const runtimeAttemptCount = runtime?.attemptCount ?? 0;
  const runtimeStatus = runtime?.status ?? null;
  const [step, setStep] = useState(0);
  const [startMode, setStartMode] = useState<StartMode>("hawala");
  const [name, setName] = useState("My Saad");
  const [purpose, setPurpose] = useState("");
  const [tools, setTools] = useState<PersonalToolId[]>([]);
  const [message, setMessage] = useState("");
  const [isPending, startTransition] = useTransition();
  const mutation = useRef(false);

  // Delight beat 1: a provisioning run that succeeds while this component is
  // mounted earns the ~2s celebration before entering chat; landing on
  // /my-saad already-ready just redirects straight through.
  const [sawProvisioning, setSawProvisioning] = useState(false);
  useEffect(() => {
    if (runtimeStatus && runtimeStatus !== "ready" && !sawProvisioning) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot latch on an external status transition
      setSawProvisioning(true);
    }
  }, [runtimeStatus, sawProvisioning]);
  useEffect(() => {
    if (runtimeStatus === "ready" && !sawProvisioning) {
      router.replace("/home?workspace=personal");
    }
  }, [router, runtimeStatus, sawProvisioning]);

  // Watch a provisioning run closely; paused while the tab is hidden. The hook
  // never stops ticking, so the callback is the gate: nothing refreshes (idle
  // tick or tab-focus) once the runtime is ready, disabled, or out of attempts.
  const provisioning =
    Boolean(runtimeStatus) && runtimeStatus !== "ready" && runtimeStatus !== "disabled" && runtimeAttemptCount < 10;
  useAdaptivePoll(
    () => { if (provisioning) router.refresh(); },
    { activeMs: 3_000, idleMs: 15_000, active: provisioning },
  );

  const selected = useMemo(() => new Set(tools), [tools]);

  function toggleTool(id: PersonalToolId) {
    setTools((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id].sort(),
    );
  }

  function goToTools() {
    if (!name.trim()) return;
    setMessage("");
    setStep(1);
  }

  function goToReview() {
    setMessage("");
    setStep(2);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.current) return;
    if (step === 0) {
      goToTools();
      return;
    }
    if (step === 1) {
      goToReview();
      return;
    }
    mutation.current = true;
    setMessage("");
    startTransition(async () => {
      try {
      const response = await fetch("/api/my-saad/setup", {
        body: JSON.stringify({ name, purpose, startMode, tools }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
      if (!response.ok) {
        setMessage(body?.error || "My Saad could not be prepared.");
        return;
      }
      // refresh() rather than reload() so this component keeps its state and
      // re-renders straight into the provisioning view below.
      router.refresh();
      } catch {
        setMessage("Setup could not be reached. Your choices are still here; check your connection and try again.");
      } finally { mutation.current = false; }
    });
  }

  function retryProvisioning() {
    if (mutation.current) return;
    mutation.current = true;
    setMessage("");
    startTransition(async () => {
      try {
      const response = await fetch("/api/my-saad/retry", { method: "POST" });
      if (!response.ok) {
        const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
        setMessage(body?.error || "My Saad could not be retried.");
        return;
      }
      router.refresh();
      } catch {
        setMessage("Setup could not be reached. Check your connection and try again.");
      } finally { mutation.current = false; }
    });
  }

  if (runtime?.status === "ready") {
    return (
      <div className={`my-saad-setup-page ${styles.setup}`}>
        {sawProvisioning ? (
          <CelebrationInterstitial
            title="Your Saad is ready."
            subtitle="Private container · your memory · your rules"
            onDone={() => router.push("/home?workspace=personal")}
          />
        ) : null}
      </div>
    );
  }

  if (runtime) {
    const stopped = runtime.status === "disabled" || runtime.attemptCount >= 10;
    const reason = runtime.errorCode ? FAILURE_REASONS[runtime.errorCode] : undefined;
    const hostSide = Boolean(runtime.errorCode && NEEDS_AN_ADMIN.has(runtime.errorCode));
    const queued = runtime.requestedTools.length ? runtime.requestedTools : tools;
    return (
      <div className={`my-saad-setup-page ${styles.setup}`}>
        <Panel as="section" pad="lg" className="my-saad-provisioning">
          <SaadMascot state={stopped ? "attention" : "working"} size="compact" />
          <WorkspacePageHeader eyebrow="My Saad · Private workspace" title={stopped ? "Needs attention" : "Getting your own space"} description={stopped ? "Provisioning stopped before the runtime was healthy. Nothing was shared." : "Preparing your private workspace, tools, and memory."} />
          <div className="provisioning-steps ui-well" aria-label="Provisioning progress">
            <TileList>
              <Tile static size="sm" data-complete="true" leading={<StatusDot tone="positive" />} leadingTone="bare" title="Agent profile saved" trailing={<Check size={14} />} />
              <Tile static size="sm" data-complete="true" leading={<StatusDot tone="positive" />} leadingTone="bare" title="Stack policy attached" trailing={<Check size={14} />} />
              <Tile
                static
                size="sm"
                leading={<StatusDot tone={stopped ? "attention" : "info"} live={!stopped} />}
                leadingTone="bare"
                title={`Container ${runtime.provisioningStatus ?? runtime.status}`}
                description={runtime.attemptCount ? `Attempt ${runtime.attemptCount}/10` : undefined}
                trailing={stopped ? <LockKeyhole size={14} /> : <LoaderCircle className="spin" size={14} />}
              />
            </TileList>
          </div>
          {queued.length && !stopped ? (
            <Panel tone="soft" pad="sm" className="provisioning-queued">
              <strong>Waiting to connect</strong>
              <ul>
                {queued.map((tool) => (
                  <li key={tool}><Pill>{personalToolLabel(tool)}</Pill></li>
                ))}
              </ul>
              <small>We&apos;ll walk you through {formatToolList(queued)} once this finishes.</small>
            </Panel>
          ) : null}
          {stopped ? (
            <Note tone="attention" className="provisioning-failure">
              <strong>{reason ?? "Provisioning did not complete."}</strong>
              {runtime.failureDetail ? <code>{runtime.failureDetail}</code> : null}
              <small>
                {hostSide
                  ? "Retrying will not clear this — an administrator has to fix the host first."
                  : "Often transient. Try again."}
              </small>
            </Note>
          ) : (
            <small>We&apos;ll keep checking while you&apos;re here.</small>
          )}
          <div className="provisioning-actions">
            {stopped ? (
              <button className="primary-button" disabled={isPending} onClick={retryProvisioning} type="button">
                {isPending ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : null}
                {isPending ? "Retrying…" : "Try again"}
              </button>
            ) : null}
            <Link className={stopped ? "ghost-button" : "secondary-button"} href="/home?workspace=company">Open Ask Stack</Link>
          </div>
          {stopped && message ? <p className="provisioning-message" aria-live="polite" role="alert">{message}</p> : null}
        </Panel>
      </div>
    );
  }

  return (
    <div className={`my-saad-setup-page ${styles.setup}`}>
      <WorkspacePageHeader eyebrow="My Saad · Private workspace" title="Make Saad yours" description="Private memory and tools, in a workspace only you can reach." actions={<SaadMascot state="welcome" size="compact" />} />

      <form className="my-saad-setup panel" onSubmit={submit}>
        <nav aria-label="Setup progress" className="setup-progress">
          {STEPS.map((entry, index) => (
            <button
              aria-current={index === step ? "step" : undefined}
              data-state={index < step ? "done" : index === step ? "active" : "upcoming"}
              disabled={index > step || isPending}
              key={entry.title}
              onClick={() => setStep(index)}
              type="button"
            >
              <span className="setup-progress-name">
                <em>{index < step ? <Check size={11} /> : String(index + 1).padStart(2, "0")}</em>
                {entry.title}
              </span>
              <span aria-hidden="true" className="setup-progress-bar" />
              <small>{entry.caption}</small>
            </button>
          ))}
        </nav>

        {step === 0 ? (
          <>
            <div className="setup-section-heading">
              <span><Compass aria-hidden="true" size={14} /></span>
              <div><strong>Starting point</strong><small>Changeable later.</small></div>
            </div>
            <div className="setup-choice-grid">
              <button aria-pressed={startMode === "hawala"} data-active={startMode === "hawala"} onClick={() => setStartMode("hawala")} type="button">
                <span className="setup-choice-icon"><BrainCircuit aria-hidden="true" size={19} /></span>
                <strong>Start with Stack</strong>
                <small>Company knowledge, skills, models, and policy.</small>
                <span className="setup-choice-check">{startMode === "hawala" ? <Check size={14} /> : null}</span>
              </button>
              <button aria-pressed={startMode === "fresh"} data-active={startMode === "fresh"} onClick={() => setStartMode("fresh")} type="button">
                <span className="setup-choice-icon"><Sparkles aria-hidden="true" size={19} /></span>
                <strong>Start fresh</strong>
                <small>Blank. Add only what you choose.</small>
                <span className="setup-choice-check">{startMode === "fresh" ? <Check size={14} /> : null}</span>
              </button>
            </div>

            <div className="setup-section-heading">
              <span><PenLine aria-hidden="true" size={14} /></span>
              <div><strong>Direction</strong><small>The start of its profile — refine it any time.</small></div>
            </div>
            <div className="setup-fields">
              <FieldStack label="Agent name" htmlFor="my-saad-agent-name">
                <TextField id="my-saad-agent-name" autoComplete="off" maxLength={40} name="agent-name" onChange={(event) => setName(event.target.value)} required value={name} />
              </FieldStack>
              <FieldStack label="What should it help you with?" htmlFor="my-saad-agent-purpose">
                <TextAreaField id="my-saad-agent-purpose" maxLength={500} name="agent-purpose" onChange={(event) => setPurpose(event.target.value)} placeholder="Product thinking, research, follow-ups, keeping projects moving…" rows={4} value={purpose} />
              </FieldStack>
            </div>

            <div className="setup-actions">
              <p aria-live="polite" role={message ? "alert" : undefined}>{message}</p>
              <button className="primary-button" disabled={!name.trim()} type="submit">
                Continue
                <ArrowRight aria-hidden="true" size={16} />
              </button>
            </div>
          </>
        ) : step === 1 ? (
          <>
            <div className="setup-section-heading">
              <span><Plug aria-hidden="true" size={14} /></span>
              <div><strong>Tools</strong><small>Optional. What {name.trim() || "your agent"} can reach.</small></div>
            </div>

            <div className="setup-tool-list">
              {PERSONAL_TOOL_PROVIDERS.map((provider) => {
                const Logo = PROVIDER_LOGOS[provider.id];
                const count = provider.tools.filter((tool) => selected.has(tool.id)).length;

                // A provider with one same-named service (Slack) reads as
                // "Slack / Slack" if it also gets a service row — make the whole
                // card the toggle instead.
                if (provider.tools.length === 1 && provider.tools[0].label === provider.name) {
                  const tool = provider.tools[0];
                  return (
                    <button
                      aria-pressed={count > 0}
                      className="setup-tool-provider setup-tool-provider-single"
                      data-active={count > 0}
                      key={provider.id}
                      onClick={() => toggleTool(tool.id)}
                      type="button"
                    >
                      <div className="connector-logo"><Logo /></div>
                      <div>
                        <strong>{provider.name}</strong>
                        <small>{provider.summary}</small>
                        <span className="setup-tool-scope">{tool.scope}</span>
                      </div>
                      <span className="setup-tool-check">{count > 0 ? <Check size={12} /> : null}</span>
                    </button>
                  );
                }

                return (
                  <div className="setup-tool-provider" data-active={count > 0} key={provider.id}>
                    <div className="setup-tool-provider-head">
                      <div className="connector-logo"><Logo /></div>
                      <div>
                        <strong>{provider.name}</strong>
                        <small>{provider.summary}</small>
                      </div>
                      {count > 0 ? <Pill tone="accent" className="setup-tool-count">{count} selected</Pill> : null}
                    </div>
                    <div className="setup-tool-grid">
                      {provider.tools.map((tool) => {
                        const active = selected.has(tool.id);
                        return (
                          <button
                            aria-pressed={active}
                            data-active={active}
                            key={tool.id}
                            onClick={() => toggleTool(tool.id)}
                            type="button"
                          >
                            <span className="setup-tool-check">{active ? <Check size={12} /> : null}</span>
                            <strong>{tool.label}</strong>
                            <small>{tool.scope}</small>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            <Note tone="positive" className="setup-boundary" icon={<LockKeyhole aria-hidden="true" />}>
              <strong>Nothing is authorized yet.</strong>
              <small>
                You&apos;re choosing what {name.trim() || "your agent"} can reach. Real
                connections happen right after your private runtime is ready — each provider
                asks for permission then, and nothing private is shared back.
              </small>
            </Note>

            <div className="setup-actions">
              <button className="ghost-button" disabled={isPending} onClick={() => setStep(0)} type="button">
                <ArrowLeft aria-hidden="true" size={16} />
                Back
              </button>
              <p aria-live="polite" role={message ? "alert" : undefined}>{message}</p>
              <button className="primary-button" disabled={isPending || !name.trim()} type="submit">
                <ArrowRight aria-hidden="true" size={16} />
                Review
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="setup-section-heading">
              <span><Sparkles aria-hidden="true" size={14} /></span>
              <div><strong>Review &amp; create</strong><small>One last look before provisioning.</small></div>
            </div>

            <KeyValueList
              className="setup-review"
              items={[
                { key: "Agent name", value: name.trim() || "My Saad" },
                ...(purpose.trim() ? [{ key: "Purpose", value: purpose.trim() }] : []),
                { key: "Starting point", value: startMode === "hawala" ? "Start with Stack" : "Start fresh" },
                { key: "Tools", value: tools.length ? formatToolList(tools) : "None — add later" },
              ]}
            />

            <div className="setup-review-next">
              <strong>What happens next</strong>
              <ol>
                <li><em>1</em> Prepare an isolated private container and memory boundary.</li>
                <li><em>2</em> Walk you through connecting the tools you picked.</li>
                <li><em>3</em> Invite you to import and distill your first memories.</li>
              </ol>
            </div>

            <div className="setup-actions">
              <button className="ghost-button" disabled={isPending} onClick={() => setStep(1)} type="button">
                <ArrowLeft aria-hidden="true" size={16} />
                Back
              </button>
              <p aria-live="polite" role={message ? "alert" : undefined}>{message}</p>
              <button className="primary-button" disabled={isPending || !name.trim()} type="submit">
                {isPending ? <LoaderCircle aria-hidden="true" className="spin" size={16} /> : <Sparkles aria-hidden="true" size={16} />}
                {isPending ? "Preparing…" : `Create ${name.trim() || "My Saad"}`}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
