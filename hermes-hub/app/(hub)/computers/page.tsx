import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ComputerWorkspace } from "@/components/computer-workspace";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { createClient } from "@/lib/supabase/server";

// SHELVED surface (see components/computer-workspace.tsx for the decision
// record). Anyone with an existing enrollment still gets an honest page where
// revoke works; everyone else lands back on the agent directory, which is
// where the nav already points (Computers has no sidebar entry).
export default async function ComputersPage() {
  await connection();

  if (previewMode) {
    // Reviewable on a laptop: the shelved card with no paired rows.
    return <div className="page"><ComputerWorkspace initialDevices={[]} /></div>;
  }

  const identity = await requireDashboardIdentity();
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("computer_devices")
    .select("id,display_name,platform,status,permission_mode,allowed_applications,maximum_action_level,last_seen_at")
    .eq("owner_user_id", identity.userId)
    .order("updated_at", { ascending: false });

  if (error) throw new Error("Your computers could not be loaded. Please retry.");

  const devices = (data ?? []).map((row) => ({
    id: String(row.id),
    name: String(row.display_name),
    platform: String(row.platform),
    status: String(row.status),
    permissionMode: String(row.permission_mode),
    allowedApplications: (row.allowed_applications ?? []) as string[],
    maximumActionLevel: Number(row.maximum_action_level ?? 0),
    lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
  }));

  // No enrollments: nothing here to manage, and nothing worth teasing from a
  // dead-end URL — the agent directory is the live surface.
  if (!devices.length) redirect("/agents");

  return (
    <div className="page">
      <ComputerWorkspace initialDevices={devices} />
    </div>
  );
}
