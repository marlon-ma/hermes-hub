import fs from "node:fs";
import path from "node:path";
import Link from "next/link";
import { Activity } from "lucide-react";
import { WorkspacePageHeader } from "@/components/workspace-page";
import styles from "@/components/system-architecture.module.css";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { ArchitectureDocViewer, type DocSection } from "@/components/architecture-doc-viewer";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";

/**
 * The master architecture document, browsable by subsystem.
 *
 * The markdown lives in this repo at docs/ARCHITECTURE-MASTER.md and ships
 * with every release, so the viewer is a plain server read + client render —
 * no database, no Supabase, nothing to sync. Admin only, like the rest of
 * /system.
 */
export default async function SystemArchitecturePage() {
  await connection();
  const identity = await requireDashboardIdentity();
  if (identity.role !== "admin" && identity.role !== "security_admin") notFound();

  const docPath = path.join(process.cwd(), "docs", "ARCHITECTURE-MASTER.md");
  let source: string;
  let updatedAt: string;
  try {
    const stat = fs.statSync(docPath);
    updatedAt = stat.mtime.toISOString();
    source = fs.readFileSync(docPath, "utf8");
  } catch {
    return (
      <div className={`page workspace-page ${styles.page}`}>
        <WorkspacePageHeader eyebrow="Operations" title="System architecture" description="The architecture reference is not available in this build." actions={<Link className="secondary-button" href="/system"><Activity size={14} /> System health</Link>} />
      </div>
    );
  }

  const sections = splitSections(source);
  return (
    <div className={`page workspace-page ${styles.page}`}>
      <WorkspacePageHeader
        eyebrow="Operations"
        title="System architecture"
        description="Explore the services, runtime boundaries, and data flows behind your workspace."
        actions={<><Link className="secondary-button" href="/system"><Activity size={14} /> System health</Link><span className="faint small">Updated {new Date(updatedAt).toLocaleDateString()}</span></>}
      />
      <ArchitectureDocViewer sections={sections} />
    </div>
  );
}

/** Split the master doc into `## `-level chapters (subsections stay inside). */
function splitSections(markdown: string): DocSection[] {
  const lines = markdown.split("\n");
  const sections: Omit<DocSection, "id">[] = [];
  let current: { title: string; body: string[] } | null = null;

  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (current) sections.push(toSection(current));
      current = { title: line.slice(3).trim(), body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) sections.push(toSection(current));

  // The file preamble (H1 + intro paragraphs before the first `## `) becomes
  // an "Overview" chapter so nothing is dropped.
  const preambleLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("# ")) continue;
    if (line.startsWith("## ")) break;
    preambleLines.push(line);
  }
  if (preambleLines.join("").trim()) {
    sections.unshift(toSection({ title: "Overview", body: preambleLines }));
  }

  return sections.map((section, index) => ({ ...section, id: `sec-${index}` }));
}

function toSection(part: { title: string; body: string[] }): Omit<DocSection, "id"> {
  return { title: part.title, body: part.body.join("\n").trim() };
}
