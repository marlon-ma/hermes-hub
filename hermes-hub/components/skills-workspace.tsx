"use client";

import { Download, Globe2, LoaderCircle, ShieldCheck, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { skillMatchesQuery } from "@/lib/skill-search";
import { toast } from "sonner";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { EmptyState, FieldStack, Note, Panel, Pill, SearchField, SectionHeader, TextField, Tile, TileList, Toolbar } from "@/components/ui";

/**
 * The Skills catalog for one personal runtime: what is installed (mirrored by
 * the worker from the container's skill directories + config), toggles that
 * ride the worker rail, and install-by-id from the Skills Hub.
 *
 * Provenance is location-derived and shown on every row: Built-in ships with
 * the vendored image, Local lives in /opt/data (owner- or agent-created), Hub
 * came from a registry install. Enabling anything non-built-in requires the
 * "I reviewed this skill" confirmation, recorded in the audit rail.
 */

type Skill = {
  name: string;
  description: string | null;
  category: string | null;
  source: "builtin" | "hub" | "local";
  enabled: boolean;
};

type PendingOp = { id: string; opKind: string; status: string };

/** One row from the open-source Skills Hub (`hermes skills search`). */
type HubResult = { name: string; identifier: string; source: string; trustLevel: string; description: string };
const HUB_SEARCH_DEBOUNCE_MS = 450;
const TRUST_LABEL: Record<string, string> = { builtin: "Official", trusted: "Trusted", community: "Community" };

type Snapshot = {
  runtimeReady: boolean;
  skills: Skill[];
  syncedAt: string | null;
  pendingOps: PendingOp[];
};

// Fast while an op is in flight (install/toggle awaiting the worker);
// otherwise a slow background refresh — no pending ops means nothing is
// likely to have changed since the last poll.
const FAST_POLL_MS = 15_000;
const SLOW_POLL_MS = 60_000;

const SOURCE_LABEL: Record<Skill["source"], string> = {
  builtin: "Built-in",
  hub: "Hub",
  local: "Created here",
};

const SOURCE_TONE: Record<Skill["source"], "neutral" | "info" | "accent"> = {
  builtin: "neutral",
  hub: "info",
  local: "accent",
};

export function SkillsWorkspace({ initial }: { initial: Snapshot }) {
  const [snapshot, setSnapshot] = useState(initial);
  const [query, setQuery] = useState("");
  const [installId, setInstallId] = useState("");
  const [installReviewed, setInstallReviewed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refreshingRef = useRef(false);
  const installingRef = useRef(false);
  const installFieldId = useId();
  // The open-source Skills Hub, searched live from the runtime as you type.
  const [hubResults, setHubResults] = useState<HubResult[]>([]);
  const [hubSearching, setHubSearching] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);
  const hubRequestRef = useRef(0);

  // `/skills?install=<id>` (the office marketplace hands off here): prefill
  // the install field so the person only has to review and confirm.
  useEffect(() => {
    // Deferred a tick: the prefill is a response to the URL, not to render,
    // and the server-rendered field must hydrate empty first.
    const timer = window.setTimeout(() => {
      try {
        const wanted = new URLSearchParams(window.location.search).get("install");
        if (wanted && wanted.trim()) {
          setInstallId(wanted.trim());
          document.getElementById(installFieldId)?.focus();
        }
      } catch {
        /* no search params, nothing to prefill */
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [installFieldId]);

  // Debounced live search; every state write happens inside the timer or the
  // response, never synchronously in the effect body. Results for a query
  // shorter than two characters are simply not rendered (hubActive below).
  useEffect(() => {
    const needle = query.trim();
    const request = ++hubRequestRef.current;
    if (needle.length < 2) return;
    const timer = window.setTimeout(() => {
      setHubSearching(true);
      void (async () => {
        try {
          const response = await fetch(`/api/personal/skills/search?q=${encodeURIComponent(needle)}`, { cache: "no-store" });
          const payload = await response.json().catch(() => ({})) as { results?: HubResult[]; error?: string };
          if (request !== hubRequestRef.current) return;
          if (!response.ok) throw new Error(payload.error || "The Skills Hub could not be searched.");
          setHubResults(payload.results ?? []);
          setHubError(null);
        } catch (error) {
          if (request !== hubRequestRef.current) return;
          setHubResults([]);
          setHubError(error instanceof Error ? error.message : "The Skills Hub could not be searched.");
        } finally {
          if (request === hubRequestRef.current) setHubSearching(false);
        }
      })();
    }, HUB_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const hubActive = query.trim().length >= 2;

  function chooseHubResult(result: HubResult) {
    setInstallId(result.identifier);
    setInstallReviewed(false);
    window.setTimeout(() => {
      const field = document.getElementById(installFieldId);
      field?.focus();
      field?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 0);
  }

  const refresh = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    try {
      const response = await fetch("/api/personal/skills", { cache: "no-store" });
      if (!response.ok) throw new Error("Skills could not be refreshed.");
      setSnapshot(await response.json() as Snapshot);
      setRefreshError(null);
    } catch {
      setRefreshError("Skills could not be refreshed. Showing your last saved inventory.");
    } finally { refreshingRef.current = false; }
  }, []);

  const busy = snapshot.pendingOps.length > 0;
  useAdaptivePoll(() => void refresh(), { activeMs: FAST_POLL_MS, idleMs: SLOW_POLL_MS, active: busy });

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return snapshot.skills;
    return snapshot.skills.filter((skill) => skillMatchesQuery(skill, needle));
  }, [snapshot.skills, query]);

  const grouped = useMemo(() => {
    const local = filtered.filter((skill) => skill.source === "local");
    const hub = filtered.filter((skill) => skill.source === "hub");
    const builtin = filtered.filter((skill) => skill.source === "builtin");
    return { builtin, hub, local };
  }, [filtered]);

  async function install() {
    if (installingRef.current || !installId.trim() || !installReviewed) return;
    installingRef.current = true;
    setInstalling(true);
    try {
      const response = await fetch("/api/personal/skills", {
        body: JSON.stringify({ action: "install", reviewed: installReviewed, skillId: installId.trim() }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error || "The skill could not be installed.");
      toast.success("Installing — the skill appears in the list once the worker finishes.");
      setInstallId("");
      setInstallReviewed(false);
      void refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The skill could not be installed.");
    } finally {
      installingRef.current = false;
      setInstalling(false);
    }
  }

  if (!snapshot.runtimeReady) {
    return (
      <EmptyState
        tone="raised"
        icon={<Sparkles aria-hidden="true" />}
        title="Create My Saad first"
        description="Skills belong to your private runtime. Set it up once and the inventory appears here."
        actions={<Link className="primary-button" href="/my-saad">Set up My Saad</Link>}
      />
    );
  }

  return (
    <div className="skills-workspace ui-stack" data-gap="lg">
      {refreshError ? (
        <Note tone="attention" role="status">
          {refreshError} <button className="soft-button" onClick={() => void refresh()} type="button">Retry</button>
        </Note>
      ) : null}

      <Toolbar className="skills-toolbar">
        <SearchField
          aria-label="Search skills"
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search installed skills and the open-source Skills Hub…"
          value={query}
        />
        {query ? <button aria-label="Clear skill search" className="icon-button" onClick={() => setQuery("")} type="button"><X aria-hidden="true" size={15} /></button> : null}
        <span className="skills-count" role="status">{filtered.length} skill{filtered.length === 1 ? "" : "s"}</span>
        {busy ? (
          <Pill tone="info"><LoaderCircle aria-hidden="true" className="spin" /> applying change</Pill>
        ) : null}
        <span className="skills-sync faint small">
          {snapshot.syncedAt ? "Inventory synced from your container." : "Waiting for the first inventory sync from your container (up to ~10 minutes)."}
        </span>
      </Toolbar>

      {grouped.local.length > 0 ? (
        <SkillGroup
          note="Skills written inside your container — by you or by Saad itself. Review the source before enabling."
          onChanged={refresh}
          skills={grouped.local}
          title="Created in your runtime"
        />
      ) : null}
      {grouped.hub.length > 0 ? (
        <SkillGroup
          note="Installed from a skills registry."
          onChanged={refresh}
          skills={grouped.hub}
          title="From the Skills Hub"
        />
      ) : null}
      {hubActive ? (
        <section className="skills-group skills-hub-results">
          <SectionHeader
            as="h2"
            title="From the open-source Skills Hub"
            count={hubResults.length}
            hint="Searched live from your runtime: official openai/anthropic skills, skills.sh, ClawHub, LobeHub, and GitHub. Pick one to prefill the install form below."
          />
          {hubSearching ? (
            <p className="faint small skills-hub-status" role="status"><LoaderCircle aria-hidden="true" className="spin" size={13} /> Searching the Skills Hub…</p>
          ) : hubError ? (
            <Note tone="attention" role="status">{hubError}</Note>
          ) : hubResults.length === 0 ? (
            <EmptyState tone="plain" title="Nothing in the Skills Hub matches" description="Try a different word — registries index by skill name and description." />
          ) : (
            <TileList well>
              {hubResults.map((result, index) => (
                <Tile
                  key={`${result.source}:${result.identifier}`}
                  index={index}
                  leading={<Globe2 size={16} />}
                  title={result.name}
                  description={<>{result.description || result.identifier}<br /><code className="skills-hub-id">{result.identifier}</code></>}
                  trailing={
                    <span className="skills-hub-actions">
                      <Pill tone={result.trustLevel === "builtin" ? "positive" : result.trustLevel === "trusted" ? "info" : "neutral"}>{TRUST_LABEL[result.trustLevel] ?? result.trustLevel}</Pill>
                      <Pill mono>{result.source}</Pill>
                      <button className="soft-button" onClick={() => chooseHubResult(result)} type="button"><Download aria-hidden="true" size={13} /> Install</button>
                    </span>
                  }
                />
              ))}
            </TileList>
          )}
        </section>
      ) : null}
      {filtered.length === 0 ? (
        <EmptyState
          title={query.trim() ? `No installed skills match “${query.trim()}”` : snapshot.syncedAt ? "No skills installed yet" : "Waiting for the first sync"}
          description={query.trim() ? "Try a shorter word, or clear the search." : snapshot.syncedAt ? "Install one from the Skills Hub below." : "Your skills will appear after the first sync from your container."}
          actions={query.trim() ? <button className="soft-button" onClick={() => setQuery("")} type="button">Clear search</button> : null}
        />
      ) : null}
      {grouped.builtin.length > 0 ? <SkillGroup
        note="Shipped with the runtime image."
        onChanged={refresh}
        skills={grouped.builtin}
        title="Built-in"
      /> : null}

      <Panel as="section" pad="md" className="skills-install">
        <SectionHeader as="h2" title="Install from the Skills Hub" eyebrow="Add a skill" hint="Search above to find a skill, or paste an id from any registry the runtime knows (official, skills.sh, ClawHub, LobeHub, GitHub)." />
        <div className="skills-install-row">
          <FieldStack label="Skill id" htmlFor={installFieldId} className="skills-install-field">
            <TextField
              id={installFieldId}
              onChange={(event) => setInstallId(event.target.value)}
              placeholder="e.g. official/creative/social-media-content-calendar"
              value={installId}
            />
          </FieldStack>
          <label className="skills-install-review">
            <input
              checked={installReviewed}
              onChange={(event) => setInstallReviewed(event.target.checked)}
              type="checkbox"
            />
            I reviewed this skill
          </label>
          <button
            className="soft-button"
            disabled={installing || !installId.trim() || !installReviewed}
            onClick={() => void install()}
            type="button"
          >
            {installing ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : <Download aria-hidden="true" size={14} />}
            Install
          </button>
        </div>
        <p className="skills-install-help faint small">The skill appears in the list above when installation finishes.</p>
      </Panel>
    </div>
  );
}

function SkillGroup({ title, note, skills, onChanged }: {
  title: string;
  note: string;
  skills: Skill[];
  onChanged: () => void;
}) {
  return (
    <section className="skills-group">
      <SectionHeader as="h2" title={title} count={skills.length} hint={note} />
      {skills.length === 0 ? (
        <EmptyState tone="plain" title="Nothing here matches" />
      ) : (
        <TileList well>
          {skills.map((skill, index) => <SkillRow key={skill.name} index={index} onChanged={onChanged} skill={skill} />)}
        </TileList>
      )}
    </section>
  );
}

function SkillRow({ skill, index, onChanged }: { skill: Skill; index: number; onChanged: () => void }) {
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const pendingRef = useRef(false);
  const needsReview = skill.source !== "builtin";

  async function toggle(reviewed: boolean) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setConfirming(false);
    try {
      const response = await fetch("/api/personal/skills", {
        body: JSON.stringify({ action: "toggle", enabled: !skill.enabled, name: skill.name, reviewed }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error || "The skill could not be updated.");
      toast.success(
        skill.enabled
          ? `Disabling ${skill.name} — new sessions stop loading it.`
          : `Enabling ${skill.name} — new sessions pick it up.`,
      );
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The skill could not be updated.");
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  function onToggleClick() {
    if (!skill.enabled && needsReview) {
      setConfirming(true);
      return;
    }
    void toggle(true);
  }

  return (
    <Tile
      static
      index={index}
      align="start"
      className="skill-row"
      data-enabled={skill.enabled}
      leading={<span className="ui-dot" data-tone={skill.enabled ? "positive" : "muted"} aria-hidden="true" />}
      leadingTone="bare"
      title={skill.name}
      description={skill.description ?? undefined}
      meta={
        <>
          <Pill tone={SOURCE_TONE[skill.source]}>{SOURCE_LABEL[skill.source]}</Pill>
          {skill.category ? <Pill>{skill.category}</Pill> : null}
          {confirming ? (
            <span className="skill-review">
              <ShieldCheck aria-hidden="true" size={13} /> This skill was not shipped with the runtime. Confirm you reviewed what it does.
              <button className="soft-button" onClick={() => void toggle(true)} type="button">I reviewed it — enable</button>
              <button className="ghost-button" onClick={() => setConfirming(false)} type="button">Cancel</button>
            </span>
          ) : null}
        </>
      }
      trailing={
        <button
          aria-label={`${skill.enabled ? "Disable" : "Enable"} ${skill.name}`}
          className="soft-button"
          disabled={pending}
          onClick={onToggleClick}
          type="button"
        >
          {pending ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : skill.enabled ? "Disable" : "Enable"}
        </button>
      }
    />
  );
}
