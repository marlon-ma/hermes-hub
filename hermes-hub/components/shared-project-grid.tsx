import { MessagesSquare, ShieldCheck, Users } from "lucide-react";
import Link from "next/link";
import { SaadMascot } from "@/components/saad-mascot";
import { EmptyState, Pill } from "@/components/ui";
import { formatDate, formatRelativeDeadline } from "@/lib/i18n";
import type { SharedProjectSummary } from "@/lib/hermes/shared-projects";

function relativeDay(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const days = Math.floor((Date.now() - date.getTime()) / 86_400_000);
  if (days < 30) return formatRelativeDeadline(value);
  return formatDate(value);
}

/** The company-wide pool, rendered under the Stack filter on /agents.
 *  Browsable, never pushed — see docs/shared-projects.md on why whole-company
 *  shares do not land in anyone's sidebar. Each project is a raised,
 *  interactive panel — no border, a soft ring and a 1px lift on hover. */
export function SharedProjectGrid({ projects }: { projects: SharedProjectSummary[] }) {
  if (!projects.length) {
    return (
      <EmptyState
        className="shared-project-empty"
        icon={<SaadMascot state="resting" size="mini" />}
        title="Nothing shared company-wide yet"
        description="A conversation shared with everyone at Stack shows up here."
      />
    );
  }

  return (
    <div className="shared-project-grid">
      {projects.map((project, index) => (
        <Link
          className="ui-panel ui-rise shared-project-card"
          data-interactive="true"
          data-pad="sm"
          href={`/projects/${project.id}`}
          key={project.id}
          style={{ "--i": Math.min(index, 12) } as React.CSSProperties}
        >
          <div className="shared-project-card-head">
            <span className="shared-project-icon"><MessagesSquare aria-hidden="true" size={17} /></span>
            {project.redactionApplied ? (
              <Pill tone="info"><ShieldCheck aria-hidden="true" /> Redacted</Pill>
            ) : null}
          </div>
          <strong>{project.title}</strong>
          <small>
            <Users aria-hidden="true" size={11} />
            {project.ownerLabel}
          </small>
          <span className="shared-project-meta">
            {project.messageCount} messages · shared {relativeDay(project.sharedAt)}
          </span>
        </Link>
      ))}
    </div>
  );
}
