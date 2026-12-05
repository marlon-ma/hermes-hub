"use client";

import type { AgentState } from "@/features/agents/state/store";
import { PlaybookTemplatesPanel } from "@/features/office/components/panels/PlaybookTemplatesPanel";
import { StandupConfigPanel } from "@/features/office/components/panels/StandupConfigPanel";
import type { OfficeStandupController } from "@/features/office/hooks/useOfficeStandupController";
import type { GatewayClient, GatewayStatus } from "@/lib/gateway/GatewayClient";

/**
 * Thin composition so existing callers keep a single Playbooks entry point.
 * The cron template presets live in PlaybookTemplatesPanel; the standup
 * schedule + notes board live in StandupConfigPanel.
 */
export function PlaybooksPanel({
  client,
  status,
  cronEnabled = true,
  agents,
  standup,
}: {
  client: GatewayClient;
  status: GatewayStatus;
  cronEnabled?: boolean;
  agents: AgentState[];
  standup: OfficeStandupController;
}) {
  return (
    <section className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <PlaybookTemplatesPanel
          client={client}
          status={status}
          cronEnabled={cronEnabled}
          agents={agents}
        />
        <StandupConfigPanel agents={agents} standup={standup} />
      </div>
    </section>
  );
}
