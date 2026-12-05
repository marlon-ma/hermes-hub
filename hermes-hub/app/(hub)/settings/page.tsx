import { WorkspacePageHeader } from "@/components/workspace-page";
import { ManagementTabs } from "@/components/management-tabs";
import styles from "@/components/manage-workspace.module.css";
import Link from "next/link";
import { connection } from "next/server";
import { ArrowRight, Brain, BrainCircuit, CircleUserRound, LockKeyhole, PlugZap, Settings2, ShieldCheck, Sparkles } from "lucide-react";
import { NotificationSettings } from "@/components/notification-settings";
import { PersonaSettingsCard } from "@/components/persona-settings";
import { PersonalExportCard } from "@/components/personal-export-card";
import { SaadNameCard } from "@/components/saad-name-card";
import { SignOutButton } from "@/components/sign-out-button";
import { Note, Panel, Pill, SectionHeader, Stack, Tile, TileList } from "@/components/ui";
import { canManageCompanyBrain } from "@/lib/hermes/company-brain-access";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { personalAgentName, readPersonalAgentSetup } from "@/lib/hermes/personal-agent";
import { previewMode } from "@/lib/hermes/preview";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import { createClient } from "@/lib/supabase/server";

// Each tab is a stack of panels and every panel carries exactly one heading —
// no section intro floats above a card that already introduces itself.
export default async function SettingsPage() {
  await connection();
  const identity = await requireDashboardIdentity();
  const supabase = previewMode ? null : await createClient();
  const [canManage, personalSetup] = await Promise.all([
    canManageCompanyBrain(identity),
    supabase ? readPersonalAgentSetup(supabase, identity.userId) : Promise.resolve(null),
  ]);
  const personalName = personalAgentName(personalSetup);
  const arrow = <ArrowRight aria-hidden="true" size={15} />;
  const initials = identity.displayName.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();

  return (
    <div className={`page settings-page ${styles.page}`}>
      <WorkspacePageHeader
        eyebrow="Make it yours"
        title="Settings"
        description="A workspace that works the way you do."
      />

      <ManagementTabs label="Settings sections" sections={[
        { id: "personal", label: "Your agent", content: <div className={styles.settingsCards}><SaadNameCard currentName={personalName} /><PersonaSettingsCard key={chatRecoveryPrincipal(identity)} draftScope={chatRecoveryPrincipal(identity)} /></div> },
        { id: "notifications", label: "Notifications", content: <div className={styles.settingsCards}><NotificationSettings /></div> },
        { id: "workspace", label: "Workspace & tools", content: <div className={styles.settingsCards}>
          <Panel as="article" className="settings-boundary-card">
            <Stack>
              <SectionHeader title="Workspace controls" hint="Where everything lives" style={{ margin: 0 }} />
              <TileList>
                <Tile href="/home" index={0} leading={<BrainCircuit aria-hidden="true" size={18} />} title="Ask Stack" description="Company knowledge · private chat" trailing={arrow} />
                <Tile href="/home?workspace=personal" index={1} leading={<CircleUserRound aria-hidden="true" size={18} />} title={personalName} description="Private memory, files, and tools" trailing={arrow} />
                <Tile href="/connections" index={2} leading={<PlugZap aria-hidden="true" size={18} />} title="Models & connections" description="Pick a model, add a provider" trailing={arrow} />
                {canManage ? <Tile href="/company-settings" index={3} leading={<Settings2 aria-hidden="true" size={18} />} title="Company Brain" description="Shared knowledge and access" trailing={arrow} /> : null}
                <Tile href="/settings/access" index={4} leading={<ShieldCheck aria-hidden="true" size={18} />} title="Access & privacy requests" description="Review requests to access your data" trailing={arrow} />
              </TileList>
              <Note tone="positive" icon={<LockKeyhole aria-hidden="true" />}>Personal data never auto-publishes to Company Brain.</Note>
            </Stack>
          </Panel>
          <Panel as="article" className="settings-boundary-card">
            <Stack>
              <SectionHeader title="Personal runtime" hint="Your own Saad" style={{ margin: 0 }} />
              <TileList>
                <Tile href="/memory" index={0} leading={<Brain aria-hidden="true" size={18} />} title="Memory" description="What Saad remembers · Know Yourself imports" trailing={arrow} />
                <Tile href="/skills" index={1} leading={<Sparkles aria-hidden="true" size={18} />} title="Skills" description="Installed capabilities and toggles" trailing={arrow} />
              </TileList>
            </Stack>
          </Panel>
        </div> },
        { id: "privacy", label: "Privacy & data", content: <div className={styles.settingsCards}>
          <Panel>
            <Stack>
              <SectionHeader title="Your data stays yours" style={{ margin: 0 }} />
              <p className={styles.sectionCopy}>Personal conversations stay private. Temporary access always has a reviewable scope and expiry.</p>
              <div><Link className="secondary-button" href="/settings/access"><ShieldCheck size={16} /> Review access requests</Link></div>
            </Stack>
          </Panel>
          <PersonalExportCard />
        </div> },
        { id: "account", label: "Account", content: <div className={styles.settingsCards}>
          <Panel as="article" className="settings-account-card">
            <Stack>
              <SectionHeader title="Signed in as" style={{ margin: 0 }} />
              <div className={styles.settingsAccountRow}>
                <span className={`avatar ${styles.settingsAvatar}`}>{initials}</span>
                <span className={styles.settingsAccountText}><strong>{identity.displayName}</strong><small>{identity.email}</small></span>
                <Pill tone="positive" dot size="lg" className={styles.settingsAccountPill}><ShieldCheck aria-hidden="true" size={13} /> Membership active</Pill>
              </div>
              <div><SignOutButton /></div>
            </Stack>
          </Panel>
        </div> },
      ]} />
    </div>
  );
}
