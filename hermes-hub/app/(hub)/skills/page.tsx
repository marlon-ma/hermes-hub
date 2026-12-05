import { connection } from "next/server";
import { WorkspacePageHeader } from "@/components/workspace-page";
import { SkillsWorkspace } from "@/components/skills-workspace";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { resolvePersonalRuntimeId } from "@/lib/hermes/personal-runtime";
import { createClient } from "@/lib/supabase/server";

/**
 * The Skills catalog: everything the owner's Personal Saad can do, with
 * provenance (built-in / hub / created here), toggles, and install-by-id.
 * The inventory is the worker's mirror of the container's skill directories —
 * the page never talks to the container.
 */
export default async function SkillsPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  const runtimeId = await resolvePersonalRuntimeId(identity).catch(() => null);

  let skills: { name: string; description: string | null; category: string | null; source: "builtin" | "hub" | "local"; enabled: boolean }[] = [];
  let syncedAt: string | null = null;
  if (runtimeId) {
    const supabase = await createClient();
    const { data } = await supabase
      .from("personal_skills_mirror")
      .select("name,description,category,source,enabled,synced_at")
      .eq("runtime_id", runtimeId)
      .order("name");
    skills = (data ?? []).map((row) => ({
      name: String(row.name),
      description: row.description ?? null,
      category: row.category ?? null,
      source: row.source as "builtin" | "hub" | "local",
      enabled: Boolean(row.enabled),
    }));
    syncedAt = data?.length ? String(data[0].synced_at) : null;
  }

  return (
    <div className="page workspace-page skills-page">
      <WorkspacePageHeader eyebrow="Your Saad's capabilities" title="Skills" description="Browse installed skills, review their source, and choose what your Saad can use." />

      <SkillsWorkspace
        initial={{ pendingOps: [], runtimeReady: Boolean(runtimeId), skills, syncedAt }}
      />
    </div>
  );
}
