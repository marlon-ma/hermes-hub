import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/manage-workspace.module.css";
import Link from "next/link";
import { Plug, ShieldCheck } from "lucide-react";
import { connection } from "next/server";
import { ActivityTimeline } from "@/components/activity-timeline";
import { Note, Panel, PanelBand, Tile, TileList } from "@/components/ui";
import type { ComposioMetricsSnapshot } from "@/lib/composio/metrics";
import { getComposioMetricsSnapshot, LATENCY_BANDS } from "@/lib/composio/metrics";
import { historyFilters } from "@/lib/hermes/activity-history";
import type { DashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { previewActivity } from "@/lib/hermes/preview-fixtures";
import { createClient } from "@/lib/supabase/server";

async function loadActivity(identity: DashboardIdentity) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("audit_events")
    .select("id,event_type,object_type,metadata,created_at")
    .eq("organization_id", identity.organizationId)
    .eq("subject_user_id", identity.userId)
    .order("created_at", { ascending: false })
    .limit(80);
  if (error) throw new Error("History could not be loaded. Please retry.");
  return data ?? [];
}

// Compact "toolkit — outcome counts" section fed by the in-process,
// privacy-preserving Composio counters (lib/composio/metrics). Counters only:
// no user ids, no account labels, no argument or payload data.
function ComposioMetricsSection({ snapshot }: { snapshot: ComposioMetricsSnapshot }) {
  const latencySummary = LATENCY_BANDS
    .map((band) => `${band} ${snapshot.latencyBands[band]}`)
    .join(" · ");
  return (
    <Panel as="section" pad="none">
      <PanelBand actions={<Plug aria-hidden="true" className="faint" size={17} />} title="App integrations" />
      <TileList className="activity-metrics-list">
        {snapshot.toolkits.map((row) => (
          <Tile
            description={Object.entries(row.outcomes).map(([outcome, count]) => `${outcome} ${count}`).join(" · ")}
            key={row.toolkit}
            static
            title={row.toolkit}
            trailing={`${row.total} ${row.total === 1 ? "call" : "calls"}`}
          />
        ))}
        {snapshot.total > 0 ? (
          <Tile description={latencySummary} static title="Latency" trailing="since last restart" />
        ) : (
          <Note>No app-integration calls since the last restart.</Note>
        )}
      </TileList>
    </Panel>
  );
}

export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const [identity, params] = await Promise.all([requireDashboardIdentity(), searchParams]);
  const requested = typeof params.filter === "string" ? params.filter : "all";
  const active = historyFilters.find((entry) => entry.value === requested) ?? historyFilters[0];
  const all = previewMode ? previewActivity() : await loadActivity(identity);
  const matches = active.matches;
  const activities = matches
    ? all.filter((item) => matches.some((prefix) => item.event_type.startsWith(prefix)))
    : all;
  // Metrics are counters only and the section unmounts entirely (renders
  // nothing, reads nothing) while the Composio flag is off.
  const composioMetrics =
    process.env.HERMES_COMPOSIO_ENABLED === "true" ? getComposioMetricsSnapshot() : null;

  return (
    <div className={`page ${styles.page}`}>
      <WorkspacePageHeader
        eyebrow="Work history"
        title="History"
        description="Your decisions and your agents’ work, connections, and completed tasks."
        actions={<span className="status-pill"><ShieldCheck size={14} /> Metadata only</span>}
      />

      <nav className="workspace-filters" aria-label="Filter history">
        {historyFilters.map((entry) => (
          <Link
            aria-current={entry.value === active.value ? "page" : undefined}
            href={entry.value === "all" ? "/activity" : `/activity?filter=${entry.value}`}
            key={entry.value}
          >
            {entry.label}
          </Link>
        ))}
      </nav>

      <ActivityTimeline key={active.value} events={activities} />
      {composioMetrics ? <ComposioMetricsSection snapshot={composioMetrics} /> : null}
    </div>
  );
}
