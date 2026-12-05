const activeBrowserStates = new Set(["awaiting_approval", "queued", "starting", "running", "paused", "takeover"]);

export function filterBrowserSessions<T extends { status: string; action: string; domain: string; agentName: string }>(sessions: T[], view: string, query: string): T[] {
  const needle = query.trim().toLocaleLowerCase();
  return sessions.filter((session) => (view === "all" || (view === "active" ? activeBrowserStates.has(session.status) : view === "completed" ? session.status === "completed" || session.status === "cancelled" : session.status === view))
    && (!needle || `${session.action} ${session.domain} ${session.agentName}`.toLocaleLowerCase().includes(needle)));
}

export function filterLearningCandidates<T extends { status: string; title: string; summary: string }>(candidates: T[], view: string, query: string): T[] {
  const needle = query.trim().toLocaleLowerCase();
  return candidates.filter((candidate) => (view === "all" || candidate.status === view)
    && (!needle || `${candidate.title} ${candidate.summary}`.toLocaleLowerCase().includes(needle)));
}

export function filterKnowledgeCards<T extends { kind: string; reviewDue: boolean }>(items: T[], kind: string, reviewDue: boolean): T[] {
  return items.filter((item) => (!kind || item.kind === kind) && (!reviewDue || item.reviewDue));
}

export function privacyRequestStatus(request: { status: string; expires_at: string }, now = Date.now()): string {
  if (request.status !== "pending" && request.status !== "approved") return request.status;
  const expiry = Date.parse(request.expires_at);
  return !Number.isFinite(expiry) || expiry <= now ? "expired" : request.status;
}
