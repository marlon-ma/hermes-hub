"use client";

import { LoaderCircle, Save, Sparkles, Undo2, Wand2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ChatDraftSave as DraftSave } from "@/lib/chat-draft-save";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";
import { Inline, Note, Panel, SectionHeader, Stack, TextAreaField } from "@/components/ui";
import styles from "./manage-workspace.module.css";

/**
 * Personality & voice — the owner's window onto SOUL.md.
 *
 * SOUL.md is the persona file the gateway re-reads on every message, so edits
 * are live without a restart. Writes go through the worker (personal op), the
 * worker keeps a timestamped backup next to the file, and this card mirrors
 * the file back via the worker's persona sync. Saving always shows a diff
 * first: you are changing how Saad fundamentally behaves.
 *
 * Presets rewrite only the `## Style` section, so a preset never clobbers the
 * owner's Role/Direction text.
 */

type PersonaState = {
  runtimeReady: boolean;
  soulContent: string | null;
  soulUpdatedAt: string | null;
  syncedAt: string | null;
  pendingWrite: boolean;
};

const DRAFT_KEY = "hawala.persona.soul.draft";
const POLL_MS = 20_000;

// The vendored runtime's fallback persona, shown as a starting point when the
// mirror has no SOUL.md content yet.
const DEFAULT_SOUL_PLACEHOLDER =
  "# My Saad\n\nDescribe how your Saad should behave: its role, what it protects, and how it speaks.\n\n## Style\n\nWarm, concise, and direct. Lead with the answer.\n";

const STYLE_PRESETS: { name: string; blurb: string; style: string }[] = [
  {
    name: "Helpful",
    blurb: "Warm, structured, leads with the answer",
    style: "Warm and structured. Lead with the answer, then the reasoning. Use headings and lists when they help scanning; keep decoration out of the way of substance.",
  },
  {
    name: "Concise",
    blurb: "Short, direct, no filler",
    style: "Be brief. Answer first, one or two sentences of context, no filler, no pleasantries. Use a list only when it is genuinely shorter than prose.",
  },
  {
    name: "Technical",
    blurb: "Precise, engineer-to-engineer",
    style: "Speak engineer-to-engineer. Precise terminology, exact commands and paths in code blocks, explicit assumptions, and honest uncertainty. Never hand-wave.",
  },
  {
    name: "Teacher",
    blurb: "Explains the why, checks understanding",
    style: "Explain the why, not just the what. Build from what the reader likely knows, use one concrete example per concept, and end with the single most important takeaway.",
  },
  {
    name: "Creative",
    blurb: "Playful, generative, offers options",
    style: "Be generative: offer options and angles, not just one answer. A light playful tone is welcome; keep it grounded and never let flourish replace substance.",
  },
];

/** Replace (or append) the `## Style` section of a SOUL.md document. */
function applyStylePreset(soul: string, styleBody: string): string {
  const styleSection = `## Style\n\n${styleBody}\n`;
  const pattern = /## Style\s*\n[\s\S]*?(?=\n## |$)/;
  if (pattern.test(soul)) return soul.replace(pattern, styleSection);
  return `${soul.trimEnd()}\n\n${styleSection}`;
}

/** Tiny line diff (LCS) — good enough for a persona file, capped for safety. */
function diffLines(before: string, after: string): { kind: "same" | "add" | "del"; text: string }[] | null {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 1_000_000) return null;
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: { kind: "same" | "add" | "del"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i += 1; j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ kind: "del", text: a[i] });
      i += 1;
    } else {
      out.push({ kind: "add", text: b[j] });
      j += 1;
    }
  }
  while (i < a.length) { out.push({ kind: "del", text: a[i] }); i += 1; }
  while (j < b.length) { out.push({ kind: "add", text: b[j] }); j += 1; }
  return out;
}

export function PersonaSettingsCard({ draftScope }: { draftScope: string }) {
  const draftKey = `${DRAFT_KEY}:${draftScope}`;
  const draftSaver = useMemo(() => new DraftSave((value) => {
    try {
      if (value) window.localStorage.setItem(draftKey, value);
      else window.localStorage.removeItem(draftKey);
    } catch { /* The editor remains usable without browser storage. */ }
  }), [draftKey]);
  useEffect(() => () => draftSaver.flush(), [draftSaver]);
  const [loadError, setLoadError] = useState(false);
  const inFlight = useRef(false);
  const [state, setState] = useState<PersonaState | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [confirmingDiff, setConfirmingDiff] = useState(false);
  const [saving, setSaving] = useState(false);
  const [baseline, setBaseline] = useState("");

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const response = await fetch("/api/personal/persona", { cache: "no-store" });
      if (!response.ok) throw new Error("Personality settings unavailable");
      const payload = await response.json() as PersonaState;
      setState(payload);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally { inFlight.current = false; }
  }, []);

  useEffect(() => {
    // Deferred a tick so the effect body never sets state synchronously.
    const initial = setTimeout(() => void load(), 0);
    return () => clearTimeout(initial);
  }, [load]);

  // Steady cadence, paused while the tab is hidden and refreshed the moment it
  // becomes visible again.
  useAdaptivePoll(() => void load(), { activeMs: POLL_MS, idleMs: POLL_MS, active: false });

  // Unsaved-changes guard while the editor is open.
  const dirty = editing && draft !== baseline;
  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  function openEditor() {
    const mirrored = state?.soulContent ?? "";
    let stored: string | null = null;
    try { stored = window.localStorage.getItem(draftKey); } catch { /* Start from the saved settings. */ }
    setBaseline(mirrored);
    if (stored && stored !== mirrored) {
      setDraft(stored);
      toast.info("Restored your unsaved draft from this browser.");
    } else {
      setDraft(mirrored || DEFAULT_SOUL_PLACEHOLDER);
    }
    setEditing(true);
    setConfirmingDiff(false);
  }

  const diff = useMemo(
    () => (confirmingDiff ? diffLines(baseline, draft) : null),
    [confirmingDiff, draft, baseline],
  );

  async function save() {
    if (saving || state?.pendingWrite) return;
    setSaving(true);
    try {
      const response = await fetch("/api/personal/persona", {
        body: JSON.stringify({ content: draft }),
        headers: { "Content-Type": "application/json" },
        method: "PUT",
      });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error || "The change could not be queued.");
      draftSaver.clear();
      setBaseline(draft);
      setConfirmingDiff(false);
      setEditing(false);
      toast.success("Applying personality changes. Your previous version is backed up.");
      void load();
    } catch (error) {
      // Keep the words safe locally; the runtime may simply be offline.
      draftSaver.schedule(draft);
      draftSaver.flush();
      toast.error(
        error instanceof Error
          ? `${error.message} Your edit is kept in this tab until it can be saved.`
          : "Runtime offline — your edit is kept in this tab until it returns.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Panel as="article">
      <Stack>
      <SectionHeader title="Personality & voice" actions={<Sparkles aria-hidden="true" className="faint" size={17} />} style={{ margin: 0 }} />
      <p className={styles.sectionCopy} style={{ marginTop: -4 }}>
        Choose how Saad writes and responds. Start with a style preset or edit the instructions.
        {state?.pendingWrite ? " A change is being applied right now." : ""}
      </p>

      {loadError ? (
        <Note tone="attention" role="alert" action={<button className="ui-note-action" type="button" onClick={() => void load()}>Try again</button>}>
          Personality settings could not be loaded.
        </Note>
      ) : !editing ? (
        <Inline>
          <button
            className="soft-button"
            disabled={!state?.runtimeReady || state.pendingWrite}
            onClick={openEditor}
            type="button"
          >
            <Wand2 aria-hidden="true" size={14} />
            {state?.pendingWrite ? "Applying changes…" : state?.runtimeReady ? "Edit personality" : state ? "Create My Saad first" : "Loading…"}
          </button>
          {state?.soulUpdatedAt ? (
            <span className="small faint">
              Last changed {new Date(state.soulUpdatedAt).toLocaleString()}
            </span>
          ) : null}
        </Inline>
      ) : (
        <>
          <div className={styles.personaPresets} role="group" aria-label="Style presets">
            {STYLE_PRESETS.map((preset) => (
              <button
                className="soft-button"
                key={preset.name}
                disabled={saving}
                onClick={() => { const next = applyStylePreset(draft, preset.style); setDraft(next); draftSaver.schedule(next); }}
                title={preset.blurb}
                type="button"
              >
                {preset.name}
              </button>
            ))}
          </div>
          <p className="small faint" style={{ margin: 0 }}>
            Presets rewrite only the “## Style” section — your Role and Direction text stays put.
          </p>
          <TextAreaField
            aria-label="Personality instructions"
            className={styles.soulEditor}
            disabled={saving}
            onChange={(event) => { setDraft(event.target.value); draftSaver.schedule(event.target.value); }}
            placeholder={DEFAULT_SOUL_PLACEHOLDER}
            rows={12}
            spellCheck={false}
            value={draft}
          />
          {confirmingDiff ? (
            <>
              <Note tone="attention">
                <strong>You&apos;re changing how Saad fundamentally behaves — review the diff.</strong>
              </Note>
              <div className={styles.soulDiff}>
                {diff === null ? (
                  <em>The change is too large to diff — review the editor content above.</em>
                ) : diff.every((line) => line.kind === "same") ? (
                  <em>No changes.</em>
                ) : (
                  diff.filter((line, index) => line.kind !== "same"
                    || diff[index - 1]?.kind === "add" || diff[index - 1]?.kind === "del"
                    || diff[index + 1]?.kind === "add" || diff[index + 1]?.kind === "del")
                    .slice(0, 400)
                    .map((line, index) => (
                      <div data-kind={line.kind === "same" ? undefined : line.kind} key={index}>
                        {line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}
                        {line.text || " "}
                      </div>
                    ))
                )}
              </div>
            </>
          ) : null}
          <Inline justify="end">
            <button
              className="soft-button"
              disabled={saving}
              onClick={() => {
                if (dirty && !window.confirm("Discard your unsaved persona edit?")) return;
                draftSaver.clear();
                setEditing(false);
                setConfirmingDiff(false);
              }}
              type="button"
            >
              <Undo2 aria-hidden="true" size={14} /> Cancel
            </button>
            {confirmingDiff ? (
              <button className="soft-button" disabled={saving || !draft.trim()} onClick={() => void save()} type="button">
                {saving ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : <Save aria-hidden="true" size={14} />}
                Save changes
              </button>
            ) : (
              <button
                className="soft-button"
                disabled={!draft.trim() || draft === baseline}
                onClick={() => setConfirmingDiff(true)}
                type="button"
              >
                <Save aria-hidden="true" size={14} /> Review &amp; save
              </button>
            )}
          </Inline>
        </>
      )}
      </Stack>
    </Panel>
  );
}
