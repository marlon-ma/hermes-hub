"use client";

import Link from "next/link";
import { Activity, BookOpen, Check, Globe, Plug, ShieldCheck } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { SearchField, SectionHeader, SelectField, Tile, TileList, Toolbar } from "@/components/ui";
import { activityEventHref, describeActivityEvent } from "@/lib/hermes/activity-history";

type HistoryEvent = { id: string; event_type: string; object_type?: string | null; metadata?: unknown; created_at: string };

function iconFor(eventType: string): { Icon: typeof Activity; tone?: "accent" | "positive" | "info" | "attention" } {
  if (/^(approval|personal.action|privacy)\./.test(eventType)) return { Icon: ShieldCheck, tone: "positive" };
  if (eventType.startsWith("task.")) return { Icon: Check, tone: "accent" };
  if (eventType.startsWith("connector.")) return { Icon: Plug, tone: "info" };
  if (eventType.startsWith("browser.")) return { Icon: Globe, tone: "info" };
  if (/^(memory|skills|import)\./.test(eventType)) return { Icon: BookOpen, tone: "accent" };
  return { Icon: Activity };
}

/**
 * History, grouped by day. Each day is a section header over a recessed list
 * of tiles — no vertical rail, no rules between events.
 */
export function ActivityTimeline({ events }: { events: HistoryEvent[] }) {
  const [query, setQuery] = useState("");
  const [days, setDays] = useState("all");
  const [now] = useState(Date.now);
  const needle = query.trim().toLocaleLowerCase();
  const visible = events.filter((event) => {
    const description = describeActivityEvent(event.event_type, event.metadata);
    return (!needle || `${event.event_type} ${description?.title ?? ""} ${description?.detail ?? ""}`.toLocaleLowerCase().includes(needle))
      && (days === "all" || Date.parse(event.created_at) >= now - Number(days) * 86_400_000);
  });
  const groups = new Map<string, HistoryEvent[]>();
  for (const event of visible) { const date = event.created_at.slice(0, 10); groups.set(date, [...(groups.get(date) ?? []), event]); }
  const filtered = Boolean(query) || days !== "all";
  return (
    <section className="activity-history">
      <Toolbar>
        <SearchField aria-label="Search recent activity" onChange={(event) => setQuery(event.target.value)} placeholder="Search recent activity…" value={query} />
        <SelectField aria-label="Activity date range" onChange={(event) => setDays(event.target.value)} value={days}>
          <option value="all">Any time</option>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
        </SelectField>
      </Toolbar>
      <p className="activity-count" role="status">{visible.length} events shown · latest {events.length} in this view</p>
      {!visible.length ? (
        <div className="ui-empty">
          <span className="ui-empty-icon"><Activity aria-hidden="true" /></span>
          <h2 className="ui-empty-title">{filtered ? "No matching activity" : "A clear record of your work"}</h2>
          <p className="ui-empty-description">{filtered ? "Try a different search or a wider date range." : "Your decisions, completed tasks, and connection changes will appear here."}</p>
          <div className="ui-empty-actions">
            {filtered
              ? <button className="secondary-button" type="button" onClick={() => { setQuery(""); setDays("all"); }}>Clear filters</button>
              : <Link className="secondary-button" href="/home">Open chat</Link>}
          </div>
        </div>
      ) : (
        <div className="activity-days">
          {[...groups].map(([date, rows], groupIndex) => (
            <section className="activity-day ui-rise" key={date} style={{ "--i": groupIndex } as CSSProperties}>
              <SectionHeader
                as="h2"
                count={rows.length}
                title={new Date(`${date}T12:00:00Z`).toLocaleDateString("en", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })}
              />
              <TileList well>
                {rows.map((event) => {
                  const description = describeActivityEvent(event.event_type, event.metadata);
                  const href = activityEventHref(event.event_type);
                  const title = description?.title ?? event.event_type.split(/[._]+/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
                  const { Icon, tone } = iconFor(event.event_type);
                  return (
                    <Tile
                      description={description?.detail ?? event.object_type ?? "Workspace event"}
                      key={event.id}
                      leading={<Icon aria-hidden="true" size={15} />}
                      leadingTone={tone}
                      static
                      title={href ? <Link href={href}>{title}</Link> : title}
                      trailing={<time dateTime={event.created_at}>{new Date(event.created_at).toLocaleTimeString("en", { hour: "numeric", minute: "2-digit", timeZone: "UTC" })} UTC</time>}
                    />
                  );
                })}
              </TileList>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}
