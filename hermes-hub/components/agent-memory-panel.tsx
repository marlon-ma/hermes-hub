import { BookOpenText, BrainCircuit, LockKeyhole } from "lucide-react";
import { EmptyState, Note } from "@/components/ui";

/**
 * Renders a profile's mirrored memory: "About you" (USER.md) and "Working
 * memory" (MEMORY.md), with the char-budget meter and the curator footer.
 *
 * Read-only v1: the control half ("forget this" as a button) needs a staged
 * worker write into the container; until that ships, the panel says plainly
 * how to make Saad forget — in chat, where deletion already works.
 */

export type MemoryDoc = {
  content: string;
  /** Untruncated length inside the runtime — the meter's numerator. */
  chars: number;
  limit: number | null;
};

export type CuratorInfo = {
  enabled?: boolean;
  interval_hours?: number;
  backup_keep?: number;
};

function relativeTime(iso: string): string | null {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const minutes = Math.round((Date.now() - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function curatorLine(curator: CuratorInfo | null): string | null {
  if (!curator?.enabled) return null;
  const hours = curator.interval_hours;
  const cadence = hours === 168 ? "weekly" : hours === 24 ? "daily" : hours ? `every ${hours}h` : "regularly";
  const backups = typeof curator.backup_keep === "number" ? ` · ${curator.backup_keep} backups kept` : "";
  return `tidied ${cadence}${backups}`;
}

/** Memory files separate entries with a lone `§` line (Hermes' own format).
 *  Split on that marker, collapse inner whitespace, and render each entry as
 *  one list row — the marker itself never reaches the page. */
function MemoryEntries({ content }: { content: string }) {
  const entries = content
    .split(content.includes("§") ? "§" : /\n(?=\s*[-*]\s)/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const rows = (values: string[], preview = false) => <ul className="agent-memory-entries">
      {values.map((entry, index) => (
        <li key={index}>
          {(preview && entry.length > 240 ? `${entry.slice(0, 237)}…` : entry).replace(/^\s*[-*]\s+/, "")}
        </li>
      ))}
    </ul>;
  const expandable = entries.length > 4 || entries.some((entry) => entry.length > 240);
  return <div className="agent-memory-current">{rows(entries.slice(0, 4), expandable)}{expandable ? <details><summary>Read all {entries.length > 1 ? `${entries.length} entries` : "context"}</summary>{rows(entries)}</details> : null}</div>;
}

function MemoryDocSection({
  doc,
  emptyCopy,
  icon,
  meterHint,
  title,
}: {
  doc: MemoryDoc | null;
  emptyCopy: string;
  icon: React.ReactNode;
  meterHint: string | null;
  title: string;
}) {
  const used = doc?.chars ?? 0;
  const limit = doc?.limit ?? null;
  return (
    <section className="memory-doc-section agent-memory-doc">
      <div className="memory-doc-section-head">
        <span className="memory-doc-section-icon">{icon}</span>
        <span className="memory-doc-section-title">{title}</span>
        {limit ? (
          <span className="memory-doc-meter">
            {used.toLocaleString("en-US")} / {limit.toLocaleString("en-US")}
          </span>
        ) : null}
      </div>
      {limit ? (
        <div
          aria-hidden
          className="memory-doc-meter-bar"
        >
          <div
            style={{
              background: used / limit > 0.9 ? "var(--attention)" : "var(--positive)",
              height: "100%",
              width: `${Math.min(100, Math.round((used / limit) * 100))}%`,
            }}
          />
        </div>
      ) : null}
      {doc && doc.content.trim() ? (
        <MemoryEntries content={doc.content} />
      ) : (
        <p className="small faint memory-doc-empty">{emptyCopy}</p>
      )}
      {meterHint && limit ? <p className="small faint agent-memory-hint">{meterHint}</p> : null}
    </section>
  );
}

export function AgentMemoryPanel({
  actions,
  curator,
  heading = true,
  memory,
  subjectName,
  syncedAt,
  user,
}: {
  /** Secondary action for the panel head (e.g. "Update in chat"); replaces the decorative icon. */
  actions?: React.ReactNode;
  curator: CuratorInfo | null;
  /** The panel's own title row. Off when the page header already names the
   *  subject (the per-agent Memory tab); on where the panel is the section
   *  (the Current memory tab on /memory). Actions still render either way. */
  heading?: boolean;
  memory: MemoryDoc | null;
  /** "Saad" for the personal page; the agent's display name otherwise. */
  subjectName: string;
  /** Null when the mirror has never synced this profile. */
  syncedAt: string | null;
  user: MemoryDoc | null;
}) {
  if (syncedAt === null) {
    return (
      <EmptyState
        tone="raised"
        icon={<BrainCircuit aria-hidden="true" size={20} />}
        titleAs="h2"
        title="Nothing mirrored yet"
        description="Memories live inside your runtime. If it is offline they will reappear here when it starts; if it just started, the first sync lands within a few minutes."
        actions={actions}
      />
    );
  }

  const tidied = curatorLine(curator);
  const synced = relativeTime(syncedAt);

  return (
    <div className="memory-mirror">
      <article className="workspace-panel panel panel-pad memory-unified" data-heading={heading}>
        {heading ? (
          <div className="panel-heading agent-memory-heading">
            <div>
              <div className="panel-title">{subjectName}&rsquo;s conversation context</div>
              <p className="memory-archive-sub">What {subjectName} brings to each conversation.</p>
            </div>
            {actions ?? <span className="faint"><BrainCircuit size={17} /></span>}
          </div>
        ) : actions ? (
          <div className="agent-memory-actions">{actions}</div>
        ) : null}
        <div className="memory-unified-sections agent-memory-sections">
          <MemoryDocSection
            doc={user}
            emptyCopy={`${subjectName} hasn't written anything down about you yet.`}
            icon={<BookOpenText size={13} />}
            meterHint={null}
            title="About you"
          />
          <MemoryDocSection
            doc={memory}
            emptyCopy={`${subjectName} hasn't written anything down yet. Memories accumulate as you work together.`}
            icon={<BrainCircuit size={13} />}
            meterHint={`When full, ${subjectName} summarizes older memories.`}
            title="Working memory"
          />
        </div>
        <Note className="agent-memory-note" icon={<LockKeyhole aria-hidden="true" />}>
          <span>
            Only you can see this
            {synced ? ` · updated ${synced}` : ""}
            {tidied ? ` · ${tidied}` : ""}.
          </span>
          <span className="agent-memory-note-hint">
            To remove something, tell {subjectName} in chat — &quot;Forget that…&quot;
          </span>
        </Note>
      </article>
    </div>
  );
}
