import { WorkspacePageHeader } from "@/components/workspace-page";
import { ArrowUpRight, Building2, ListTodo, MessageSquare, Users } from "lucide-react";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { OfficeFrame } from "@/components/office-frame";
import { EmptyState, SegmentedTabs, Tile, TileList } from "@/components/ui";
import styles from "@/components/workspace-experience.module.css";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { mintOfficeToken } from "@/lib/hermes/office-token";
import { getPersonalRuntimeState } from "@/lib/hermes/runtime-queue";
import {
  resolveAuthorizedRuntime,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";

// The 3D office (vendored Claw3D, served by the office3d service under
// /office3d) is embedded same-origin via Caddy path routing. The iframe URL
// carries a short-lived signed token; the office adapter resolves the actual
// runtime target server-side, so no runtime credentials reach the browser.
export default async function OfficePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const params = await searchParams;
  if (!hasSupabaseConfig) {
    return <OfficeUnavailable message="The live office opens once this workspace is connected." workspaceMode={params.workspace === "personal" ? "personal" : "company"} />;
  }
  const identity = await requireDashboardIdentity();

  // `?workspace=` mirrors /home: absent means company, and a personal link
  // before the personal runtime is provisioned lands on the setup page rather
  // than a routing error.
  const workspaceMode = params.workspace === "personal" ? "personal" : "company";
  if (workspaceMode === "personal") {
    const personalRuntime = await getPersonalRuntimeState(identity);
    if (personalRuntime?.status !== "ready") redirect("/my-saad");
  }

  let token: string | null = null;
  let unavailableReason: string | null = null;
  try {
    const { runtimeId } = await resolveAuthorizedRuntime(identity, workspaceMode);
    token = mintOfficeToken({
      uid: identity.userId,
      org: identity.organizationId,
      rt: runtimeId,
      mode: workspaceMode,
    });
  } catch (error) {
    if (error instanceof RuntimeRoutingError) {
      unavailableReason = error.message;
    } else if (error instanceof Error && error.message.includes("OFFICE_GATEWAY_SECRET")) {
      unavailableReason = "The 3D office is not configured on this deployment yet.";
    } else {
      throw error;
    }
  }

  if (!token) {
    return <OfficeUnavailable message={unavailableReason ?? "Your office is unavailable right now."} workspaceMode={workspaceMode} />;
  }

  const src = `/office3d/office?hubToken=${encodeURIComponent(token)}`;
  // The client wrapper reads ?focus=/?board=/?chat= itself (useSearchParams),
  // so a deep-link change does not re-render this server component or remint
  // the token — the running office just receives a new bridge message.
  // Switching ?workspace= DOES re-render: the token (and so the iframe src)
  // changes, and the frame reloads against the other workspace's tenant.
  // The chat pane beside the frame is the hub's own composer, so it needs the
  // same recovery principal the chat pages hand HermesComposer.
  const firstName = identity.displayName.trim().split(/\s+/)[0] || undefined;
  return (
    <div className="office-embed">
      <Suspense fallback={null}>
        <OfficeFrame
          firstName={firstName}
          recoveryPrincipal={chatRecoveryPrincipal(identity)}
          src={src}
          workspaceMode={workspaceMode}
        />
      </Suspense>
    </div>
  );
}

const DESTINATIONS = [
  { href: "/agents", label: "Agent directory", description: "Find an agent and open its workspace.", Icon: Users },
  { href: "/tasks", label: "Tasks & routines", description: "Check progress and see what finished.", Icon: ListTodo },
] as const;

function OfficeUnavailable({ message, workspaceMode }: { message: string; workspaceMode: "company" | "personal" }) {
  const destinations = [
    ...DESTINATIONS,
    { href: `/home?workspace=${workspaceMode}`, label: "Open chat", description: "Continue a conversation or start a new one.", Icon: MessageSquare },
  ];
  return <div className={`page workspace-page ${styles.workspace}`}>
    <WorkspacePageHeader eyebrow="Your workspace" title="Office" description="A shared view of your agents and their work." />
    <SegmentedTabs
      className="workspace-tabs office-closed-tabs"
      label="Office workspace"
      value={workspaceMode}
      items={[
        { id: "company", label: "Company", href: "/office?workspace=company" },
        { id: "personal", label: "Personal", href: "/office?workspace=personal" },
      ]}
    />
    <div className={styles.officeUnavailable}>
      <EmptyState
        className="office-closed"
        icon={<Building2 aria-hidden="true" />}
        title="The office isn’t open yet"
        titleAs="h2"
        description={message}
      />
      <TileList well className={styles.officeDestinations}>
        {destinations.map(({ href, label, description, Icon }, index) => (
          <Tile
            key={href}
            href={href}
            index={index}
            leading={<Icon size={18} />}
            title={label}
            description={description}
            trailing={<ArrowUpRight size={16} />}
          />
        ))}
      </TileList>
    </div>
  </div>;
}
