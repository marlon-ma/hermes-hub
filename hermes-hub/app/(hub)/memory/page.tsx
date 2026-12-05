import Link from "next/link";
import { connection } from "next/server";
import { AgentMemoryPanel, type MemoryDoc } from "@/components/agent-memory-panel";
import { MemoryWorkspace } from "@/components/memory-workspace";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { readProfileMemory } from "@/lib/hermes/profile-memory";
import { previewMode } from "@/lib/hermes/preview";
import { createClient } from "@/lib/supabase/server";

/**
 * Memory (personal trust domain). One page, two halves of the same story:
 * what Saad remembers right now — the owner-only runtime_agent_profile_state
 * mirror, RLS-scoped to the caller's own runtime — and Know Yourself, which
 * feeds it by importing official AI-chat exports (ChatGPT / Claude / Gemini
 * Takeout) through /api/personal/import/*.
 *
 * The 'default' profile is the home root, which is where My Saad's own memory
 * lives. Agents with their own profile keep their own memory, shown on each
 * agent's page instead.
 */

/** The mirror is read-only here; editing happens in chat, where deletion already works. */
const updateInChat = (
  <Link className="soft-button" href="/home?workspace=personal&prefill=I%20want%20to%20update%20what%20you%20remember%20about%20me.%20">
    Update in chat
  </Link>
);

function toDoc(content: string, chars: number, limit: number | null): MemoryDoc {
  return { chars, content, limit };
}

export default async function MemoryPage() {
  await connection();

  if (previewMode) {
    return (
      <MemoryWorkspace
        mirror={
          <AgentMemoryPanel
            actions={updateInChat}
            curator={{ enabled: true, interval_hours: 168, backup_keep: 5 }}
            memory={toDoc("- Prefers answers in Chinese, product copy in English\n- Weekly fintech digest ships at 09:00 Berlin", 104, 2200)}
            subjectName="Saad"
            syncedAt={new Date().toISOString()}
            user={toDoc("- Works at Stack\n- Timezone: Europe/Berlin", 44, 1500)}
          />
        }
        preview
      />
    );
  }

  const identity = await requireDashboardIdentity();
  const supabase = await createClient();
  const [setupResult, profileMemory] = await Promise.all([
    supabase
      .from("personal_agent_setups")
      .select("display_name")
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .maybeSingle(),
    readProfileMemory(identity, "default"),
  ]);

  const saadName = setupResult.data?.display_name || "Saad";

  return (
    <MemoryWorkspace
      key={`${identity.organizationId}:${identity.userId}`}
      mirror={
        <AgentMemoryPanel
          curator={profileMemory?.curator ?? null}
          memory={profileMemory ? toDoc(profileMemory.memoryContent, profileMemory.memoryChars, profileMemory.memoryCharLimit) : null}
          subjectName={saadName}
          syncedAt={profileMemory?.syncedAt ?? null}
          user={profileMemory ? toDoc(profileMemory.userContent, profileMemory.userChars, profileMemory.userCharLimit) : null}
        />
      }
    />
  );
}
