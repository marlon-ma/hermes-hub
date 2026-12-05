"use client";

import { RoutinesWorkspace } from "@/components/routines-workspace";

/** Keep every existing routine action bound to this registered installation. */
export function AgentRoutines({ installationId }: { installationId: string }) {
  return <RoutinesWorkspace installationId={installationId} series={[]} runtimeFilter={null} search="" onOpen={() => {}} />;
}
