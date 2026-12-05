"use client";

import { Plus, Trash2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { SelectField, TextAreaField, TextField, Tile, TileList } from "@/components/ui";
import {
  ATS_VENDORS,
  ATS_VENDOR_LABELS,
  type AtsVendor,
  type JobHuntProfile,
  type JobHuntSource,
} from "@/lib/hermes/job-hunt-types";

/** Standard ATS questions, in the order forms usually ask them. Seeded empty so
 *  the person sees what the pipeline will need before a form blocks on it. */
const ANSWER_FIELDS: Array<{ key: string; label: string; hint?: string }> = [
  { key: "work_authorization", label: "Are you authorized to work in this country?" },
  { key: "requires_sponsorship", label: "Will you now or in the future require sponsorship?" },
  { key: "notice_period", label: "Earliest start date or notice period" },
  { key: "salary_expectation", label: "Salary expectation" },
  { key: "linkedin_url", label: "LinkedIn URL" },
  { key: "portfolio_url", label: "Portfolio or GitHub URL" },
  { key: "how_did_you_hear", label: "How did you hear about us?" },
  {
    key: "eeo_gender",
    label: "Demographic questions",
    hint: "Left blank means the pipeline declines to answer rather than guessing.",
  },
];

const EMPTY_CRITERIA = {
  excludeCompanies: [] as string[],
  keywords: [] as string[],
  locations: [] as string[],
  minBaseComp: null as number | null,
  remote: "any" as "any" | "remote" | "onsite",
  seniority: [] as string[],
  titles: [] as string[],
};

function draftFrom(profile: JobHuntProfile | null) {
  return {
    answerBank: profile?.answerBank ?? {},
    autoApply: profile?.autoApply ?? false,
    baseResumeMarkdown: profile?.baseResumeMarkdown ?? "",
    contactEmail: profile?.contactEmail ?? "",
    contactPhone: profile?.contactPhone ?? "",
    coverLetterNotes: profile?.coverLetterNotes ?? "",
    criteria: profile?.criteria ?? EMPTY_CRITERIA,
    dailyCap: profile?.dailyCap ?? 10,
    followUpAfterDays: profile?.followUpAfterDays ?? 7,
    fullName: profile?.fullName ?? "",
    maxFollowUps: profile?.maxFollowUps ?? 2,
    scoreThreshold: profile?.scoreThreshold ?? 70,
  };
}

/** Comma-separated in the input, a list in the payload — the shortest editor
 *  for a handful of short strings. */
function listValue(items: string[]): string {
  return items.join(", ");
}

function parseList(value: string): string[] {
  return value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

export function JobHuntSetup({
  profile,
  sources,
  onProfileSaved,
  onSourcesChanged,
}: {
  profile: JobHuntProfile | null;
  sources: JobHuntSource[];
  onProfileSaved: (profile: JobHuntProfile) => void;
  onSourcesChanged: (sources: JobHuntSource[]) => void;
}) {
  const [draft, setDraft] = useState(() => draftFrom(profile));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function set<K extends keyof ReturnType<typeof draftFrom>>(
    key: K,
    value: ReturnType<typeof draftFrom>[K],
  ) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function setCriteria<K extends keyof typeof EMPTY_CRITERIA>(
    key: K,
    value: (typeof EMPTY_CRITERIA)[K],
  ) {
    setDraft((current) => ({ ...current, criteria: { ...current.criteria, [key]: value } }));
  }

  async function save() {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/personal/job-hunt/profile", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draft),
      });
      const payload = (await response.json()) as { profile?: JobHuntProfile; error?: string };
      if (!response.ok || !payload.profile) {
        setError(payload.error ?? "Setup could not be saved.");
        return;
      }
      onProfileSaved(payload.profile);
      setDraft(draftFrom(payload.profile));
      setNotice("Saved.");
    } catch {
      setError("Setup could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="job-hunt-setup">
      <ResumeCard
        profile={profile}
        markdown={draft.baseResumeMarkdown}
        onMarkdown={(value) => set("baseResumeMarkdown", value)}
        onUploaded={(next) => {
          onProfileSaved(next);
          setDraft(draftFrom(next));
        }}
      />

      <section className="panel panel-pad">
        <div className="panel-heading"><span className="panel-title">You</span></div>
        <div className="job-hunt-grid">
          <Field label="Full name">
            <TextField value={draft.fullName}
              onChange={(event) => set("fullName", event.target.value)} />
          </Field>
          <Field label="Email applications come from">
            <TextField type="email" value={draft.contactEmail}
              onChange={(event) => set("contactEmail", event.target.value)} />
          </Field>
          <Field label="Phone">
            <TextField value={draft.contactPhone}
              onChange={(event) => set("contactPhone", event.target.value)} />
          </Field>
        </div>
      </section>

      <section className="panel panel-pad">
        <div className="panel-heading">
          <span className="panel-title">What you are looking for</span>
        </div>
        <div className="job-hunt-grid">
          <Field label="Titles" hint="Comma separated">
            <TextField value={listValue(draft.criteria.titles)}
              onChange={(event) => setCriteria("titles", parseList(event.target.value))} />
          </Field>
          <Field label="Locations" hint="Comma separated">
            <TextField value={listValue(draft.criteria.locations)}
              onChange={(event) => setCriteria("locations", parseList(event.target.value))} />
          </Field>
          <Field label="Seniority" hint="e.g. senior, staff">
            <TextField value={listValue(draft.criteria.seniority)}
              onChange={(event) => setCriteria("seniority", parseList(event.target.value))} />
          </Field>
          <Field label="Must mention" hint="Keywords the JD should contain">
            <TextField value={listValue(draft.criteria.keywords)}
              onChange={(event) => setCriteria("keywords", parseList(event.target.value))} />
          </Field>
          <Field label="Never apply to" hint="Companies to skip outright">
            <TextField value={listValue(draft.criteria.excludeCompanies)}
              onChange={(event) => setCriteria("excludeCompanies", parseList(event.target.value))} />
          </Field>
          <Field label="Remote">
            <span className="ui-field">
              <select value={draft.criteria.remote}
                onChange={(event) =>
                  setCriteria("remote", event.target.value as "any" | "remote" | "onsite")}>
                <option value="any">Either</option>
                <option value="remote">Remote only</option>
                <option value="onsite">On-site only</option>
              </select>
              <ChevronDown aria-hidden="true" className="ui-select-caret" />
            </span>
          </Field>
          <Field label="Base salary floor" hint="Postings below this are skipped when stated">
            <TextField type="number" min={0} step={5000}
              value={draft.criteria.minBaseComp ?? ""}
              onChange={(event) =>
                setCriteria("minBaseComp", event.target.value ? Number(event.target.value) : null)} />
          </Field>
        </div>
        <Field label="How your cover letters should read">
          <TextAreaField rows={3} value={draft.coverLetterNotes}
            onChange={(event) => set("coverLetterNotes", event.target.value)}
            placeholder="Direct, specific, no superlatives. Lead with the payments work." />
        </Field>
      </section>

      <SourcesCard sources={sources} onChanged={onSourcesChanged} />

      <section className="panel panel-pad">
        <div className="panel-heading">
          <span className="panel-title">Standard application questions</span>
        </div>
        <p className="muted small">
          Application forms ask the same things every time. Answer them once and
          the pipeline fills them in. A question with no answer here stops the
          application instead of being guessed at.
        </p>
        <div className="job-hunt-grid">
          {ANSWER_FIELDS.map((field) => (
            <Field key={field.key} label={field.label} hint={field.hint}>
              <TextField
                value={draft.answerBank[field.key] ?? ""}
                onChange={(event) =>
                  set("answerBank", { ...draft.answerBank, [field.key]: event.target.value })}
              />
            </Field>
          ))}
        </div>
      </section>

      <section className="panel panel-pad">
        <div className="panel-heading"><span className="panel-title">Autonomy</span></div>
        <label className="task-check job-hunt-autoapply">
          <input type="checkbox" checked={draft.autoApply}
            onChange={(event) => set("autoApply", event.target.checked)} />
          <span>
            <strong>Apply without asking me first.</strong>{" "}
            Applications above the match score go out on their own, up to the
            daily cap. Turn this off and the pipeline still finds and tailors —
            it just stops before sending.
          </span>
        </label>
        <div className="job-hunt-grid">
          <Field label="Minimum match score to apply">
            <TextField type="number" min={0} max={100} value={draft.scoreThreshold}
              onChange={(event) => set("scoreThreshold", Number(event.target.value))} />
          </Field>
          <Field label="Applications per day" hint="A hard ceiling, not a target">
            <TextField type="number" min={0} max={50} value={draft.dailyCap}
              onChange={(event) => set("dailyCap", Number(event.target.value))} />
          </Field>
          <Field label="Follow up after (days)">
            <TextField type="number" min={1} max={60} value={draft.followUpAfterDays}
              onChange={(event) => set("followUpAfterDays", Number(event.target.value))} />
          </Field>
          <Field label="Maximum follow-ups">
            <TextField type="number" min={0} max={5} value={draft.maxFollowUps}
              onChange={(event) => set("maxFollowUps", Number(event.target.value))} />
          </Field>
        </div>
      </section>

      {error ? <p className="inline-error" role="alert">{error}</p> : null}
      <div className="job-hunt-save">
        <span className="faint small">{notice ?? "Changes apply from the next run."}</span>
        <button type="button" className="primary-button" disabled={saving} onClick={save}>
          {saving ? "Saving…" : "Save setup"}
        </button>
      </div>
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  // A <label> wrapper so the control is labelled implicitly (the field is a
  // descendant), which keeps getByLabel() working without threading ids.
  return (
    <label className="ui-field-stack task-field">
      <span className="ui-label">{label}</span>
      {children}
      {hint ? <span className="ui-field-help">{hint}</span> : null}
    </label>
  );
}

function ResumeCard({
  profile,
  markdown,
  onMarkdown,
  onUploaded,
}: {
  profile: JobHuntProfile | null;
  markdown: string;
  onMarkdown: (value: string) => void;
  onUploaded: (profile: JobHuntProfile) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<string | null>(null);

  async function upload(file: File) {
    setStatus("Uploading…");
    const body = new FormData();
    body.append("resume", file);
    try {
      const response = await fetch("/api/personal/job-hunt/resume", { method: "POST", body });
      const payload = (await response.json()) as {
        profile?: JobHuntProfile;
        pendingConversion?: boolean;
        error?: string;
      };
      if (!response.ok || !payload.profile) {
        setStatus(payload.error ?? "The resume could not be saved.");
        return;
      }
      onUploaded(payload.profile);
      setStatus(
        payload.pendingConversion
          ? "Uploaded. The next run converts it to text you can edit here."
          : "Uploaded.",
      );
    } catch {
      setStatus("The resume could not be saved.");
    }
  }

  return (
    <section className="panel panel-pad">
      <div className="panel-heading">
        <span className="panel-title">Base resume</span>
        <button
          type="button"
          className="soft-button"
          disabled={!profile}
          title={profile ? undefined : "Save your setup once first"}
          onClick={() => input.current?.click()}
        >
          <Upload aria-hidden="true" size={14} /> Upload
        </button>
      </div>
      <input
        ref={input}
        type="file"
        accept=".md,.markdown,.txt,.pdf,.docx"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void upload(file);
          event.target.value = "";
        }}
      />
      <div className="job-hunt-panel-copy">
        <p className="muted small">
          This text is what every tailored resume starts from. Tailoring may
          reorder and reword it — it never invents experience you have not written
          here.
        </p>
        {profile?.baseResumeFilename ? (
          <p className="faint small">
            From {profile.baseResumeFilename}
            {profile.baseResumeUpdatedAt
              ? `, updated ${new Date(profile.baseResumeUpdatedAt).toLocaleDateString()}`
              : ""}
          </p>
        ) : null}
      </div>
      <div className="ui-field job-hunt-resume-field" data-multiline="true">
        <textarea
          aria-label="Base resume"
          className="job-hunt-resume-input"
          rows={12}
          value={markdown}
          onChange={(event) => onMarkdown(event.target.value)}
          placeholder="# Your name&#10;&#10;## Experience&#10;…"
        />
      </div>
      {status ? <p className="faint small">{status}</p> : null}
    </section>
  );
}

function SourcesCard({
  sources,
  onChanged,
}: {
  sources: JobHuntSource[];
  onChanged: (sources: JobHuntSource[]) => void;
}) {
  const [vendor, setVendor] = useState<AtsVendor>("greenhouse");
  const [slug, setSlug] = useState("");
  const [company, setCompany] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function add() {
    if (!slug.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/personal/job-hunt/sources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ atsVendor: vendor, boardSlug: slug.trim(), companyName: company.trim() }),
      });
      const payload = (await response.json()) as { source?: JobHuntSource; error?: string };
      if (!response.ok || !payload.source) {
        setError(payload.error ?? "The board could not be added.");
        return;
      }
      onChanged([...sources, payload.source]);
      setSlug("");
      setCompany("");
    } catch {
      setError("The board could not be added.");
    } finally {
      setBusy(false);
    }
  }

  async function changeSource(source: JobHuntSource, remove: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/personal/job-hunt/sources/${encodeURIComponent(source.id)}`, {
        method: remove ? "DELETE" : "PATCH",
        ...(!remove ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: !source.enabled }) } : {}),
      });
      const payload = await response.json().catch(() => ({})) as { source?: JobHuntSource; error?: string };
      if (!response.ok || (!remove && !payload.source)) throw new Error(payload.error ?? "The watchlist could not be updated. Try again.");
      onChanged(remove ? sources.filter((entry) => entry.id !== source.id)
        : sources.map((entry) => entry.id === source.id ? payload.source! : entry));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The watchlist could not be updated. Try again.");
    } finally { setBusy(false); }
  }

  return (
    <section className="panel panel-pad">
      <div className="panel-heading"><span className="panel-title">Boards to watch</span></div>
      <p className="muted small">
        Companies publish their openings on one of a handful of applicant
        tracking systems. Add a company by the name in its careers URL — for
        <code> boards.greenhouse.io/stripe</code> that is <code>stripe</code>.
      </p>

      <div className="job-hunt-source-add">
        <SelectField aria-label="Job board provider" value={vendor}
          onChange={(event) => setVendor(event.target.value as AtsVendor)}>
          {ATS_VENDORS.map((entry) => (
            <option key={entry} value={entry}>{ATS_VENDOR_LABELS[entry]}</option>
          ))}
        </SelectField>
        <TextField aria-label="Board name" placeholder="board name" value={slug}
          onChange={(event) => setSlug(event.target.value)} />
        <TextField aria-label="Company (optional)" placeholder="Company (optional)" value={company}
          onChange={(event) => setCompany(event.target.value)} />
        <button type="button" className="soft-button" disabled={busy || !slug.trim()} onClick={add}>
          <Plus aria-hidden="true" size={14} /> Add
        </button>
      </div>
      {error ? <p className="inline-error" role="alert">{error}</p> : null}

      {sources.length === 0 ? (
        <p className="faint small">No boards yet — the pipeline has nowhere to look.</p>
      ) : (
        <TileList as="ul" well className="job-hunt-sources">
          {sources.map((source, index) => (
            <li key={source.id} data-enabled={source.enabled}>
              <Tile
                static
                index={index}
                size="sm"
                className="job-hunt-source"
                data-enabled={source.enabled}
                leading={<span className="ui-dot" data-tone={source.lastError ? "attention" : source.enabled ? "positive" : "muted"} aria-hidden="true" />}
                leadingTone="bare"
                title={<span className="job-hunt-source-name">{source.companyName ?? source.boardSlug}<span className="faint small"> · {ATS_VENDOR_LABELS[source.atsVendor]}</span></span>}
                description={source.lastError ? <span className="job-hunt-source-error">{source.lastError}</span> : undefined}
                trailing={
                  <>
                    <label className="task-check">
                      <input type="checkbox" aria-label={`Watch ${source.companyName ?? source.boardSlug}`} disabled={busy} checked={source.enabled} onChange={() => void changeSource(source, false)} />
                      <span className="small">Watch</span>
                    </label>
                    <button type="button" className="icon-button" aria-label={`Remove ${source.companyName ?? source.boardSlug} board`} disabled={busy}
                      onClick={() => void changeSource(source, true)}>
                      <Trash2 aria-hidden="true" size={14} />
                    </button>
                  </>
                }
              />
            </li>
          ))}
        </TileList>
      )}
    </section>
  );
}
