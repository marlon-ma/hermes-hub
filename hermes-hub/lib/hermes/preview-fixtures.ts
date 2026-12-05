import "server-only";
import type { ActionApproval } from "@/components/approval-list";
import type { PrivacyAccessRequest } from "@/components/privacy-access-list";
import type { HubAgent } from "@/lib/hermes/agent-hub";
import type { KanbanTask } from "@/lib/hermes/kanban";
import type { BrowserControlData } from "@/lib/hermes/browser-control";
import type { JobHuntData } from "@/lib/hermes/job-hunt";
import type { NotificationFeedRow } from "@/lib/hermes/notification-feed";
import type { PreviewVariant } from "@/lib/hermes/preview-variants";
import type { RuntimeConversationSummary } from "@/lib/hermes/runtime-queue";

// A real 320×200 JPEG so the Browser page's action history shows a clickable
// screenshot thumbnail in preview (the worker returns screenshots inline).
const PREVIEW_SCREENSHOT_BASE64 = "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";
const PREVIEW_SCREENSHOT_BYTES = Math.floor(PREVIEW_SCREENSHOT_BASE64.length * 3 / 4);

// Sample data behind the local UI preview. Shapes mirror what the real loaders
// return so the components stay honest — if a component would break on real
// data it breaks here too. Nothing in this file is reachable in production;
// every caller guards on `previewMode` first.
//
// Timestamps are relative to render time so "3 hours ago" stays plausible.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ago(ms: number) {
  return new Date(Date.now() - ms).toISOString();
}

function ahead(ms: number) {
  return new Date(Date.now() + ms).toISOString();
}

export type PreviewRuntimeState = {
  attemptCount: number;
  errorCode: string | null;
  failureDetail: string | null;
  provisioningStatus: string | null;
  requestedTools: ("calendar" | "drive" | "gmail" | "slack")[];
  status: string;
};

export function previewRuntimeState(variant: PreviewVariant): PreviewRuntimeState | null {
  switch (variant) {
    case "fresh":
      return null;
    case "provisioning":
      return {
        attemptCount: 2,
        errorCode: null,
        failureDetail: null,
        provisioningStatus: "starting_container",
        requestedTools: ["calendar", "gmail", "slack"],
        status: "provisioning",
      };
    case "failed":
      return {
        attemptCount: 10,
        errorCode: "container_start_timeout",
        failureDetail: "Container did not report healthy within 180s on attempt 10.",
        provisioningStatus: "failed",
        requestedTools: ["gmail", "slack"],
        status: "disabled",
      };
    case "ready":
      return {
        attemptCount: 0,
        errorCode: null,
        failureDetail: null,
        provisioningStatus: "completed",
        requestedTools: ["calendar", "drive", "gmail", "slack"],
        status: "ready",
      };
  }
}

export function previewConversations(
  workspaceMode: "company" | "personal",
): RuntimeConversationSummary[] {
  if (workspaceMode === "personal") {
    return [
      { conversationId: "p-1", messageCount: 14, source: "dashboard", title: "Weekly ops report draft", updatedAt: ago(35 * MINUTE), workspaceMode: "personal" },
      { conversationId: "p-2", messageCount: 6, source: "slack", title: "Follow up with the Lagos corridor team", updatedAt: ago(4 * HOUR), workspaceMode: "personal" },
      { conversationId: "p-3", messageCount: 22, source: "dashboard", title: "Inbox triage — Tuesday", updatedAt: ago(1 * DAY), workspaceMode: "personal" },
      { conversationId: "p-4", messageCount: 3, source: "dashboard", title: "Compare settlement fee models", updatedAt: ago(3 * DAY), workspaceMode: "personal" },
    ];
  }
  return [
    { conversationId: "c-1", messageCount: 9, source: "dashboard", title: "What is our refund policy for delayed transfers?", updatedAt: ago(50 * MINUTE), workspaceMode: "company" },
    { conversationId: "c-2", messageCount: 4, source: "dashboard", title: "Onboarding checklist for a new corridor", updatedAt: ago(6 * HOUR), workspaceMode: "company" },
    { conversationId: "c-3", messageCount: 17, source: "dashboard", title: "Summarize the Q3 compliance review", updatedAt: ago(2 * DAY), workspaceMode: "company" },
  ];
}

export function previewActivity() {
  return [
    { id: "a-1", event_type: "agent.run.completed", object_type: "My Saad", created_at: ago(12 * MINUTE) },
    { id: "a-2", event_type: "connector.gmail.read", object_type: "Gmail · Work", created_at: ago(48 * MINUTE) },
    { id: "a-3", event_type: "approval.granted", object_type: "browser.session.start", created_at: ago(3 * HOUR) },
    { id: "a-4", event_type: "browser.session.completed", object_type: "portal.example.com", created_at: ago(3 * HOUR) },
    { id: "a-5", event_type: "connector.slack.message_sent", object_type: "Slack · #ops", created_at: ago(9 * HOUR) },
    { id: "a-6", event_type: "company_brain.release.activated", object_type: "v12", created_at: ago(2 * DAY) },
    { id: "a-7", event_type: "agent.installed", object_type: "Support Triage", created_at: ago(5 * DAY) },
  ];
}

export function previewNotifications(): NotificationFeedRow[] {
  return [
    {
      id: "n-1",
      event_kind: "approval_pending",
      title: "Saad needs an approval",
      body: "browser.session.start on portal.example.com is waiting for you.",
      hub_link: "/approvals",
      status: "sent",
      error_code: null,
      read_at: null,
      created_at: ago(9 * MINUTE),
    },
    {
      id: "n-2",
      event_kind: "task_blocked_needs_input",
      title: "A task is blocked on your input",
      body: "\"September settlement download\" asked a question and stopped.",
      hub_link: "/tasks",
      status: "suppressed",
      error_code: "slack_not_linked",
      read_at: null,
      created_at: ago(2 * HOUR),
    },
    {
      id: "n-3",
      event_kind: "agent_run_completed",
      title: "Agent run completed",
      body: "Support Triage finished its overnight sweep.",
      hub_link: null,
      status: "sent",
      error_code: null,
      read_at: ago(1 * DAY),
      created_at: ago(1 * DAY),
    },
    {
      id: "n-4",
      event_kind: "project_shared",
      title: "A project was shared with you",
      body: "\"Quarterly close\" is now in your projects.",
      hub_link: "/projects",
      status: "failed",
      error_code: "dm_delivery_failed",
      read_at: ago(2 * DAY),
      created_at: ago(3 * DAY),
    },
  ];
}

export function previewApprovals(): ActionApproval[] {
  return [
    {
      id: "ap-1",
      action: "browser.session.start",
      payload_summary: { domain: "portal.example.com", reason: "Download the September settlement statement" },
      status: "pending",
      expires_at: ahead(22 * MINUTE),
      created_at: ago(8 * MINUTE),
    },
    {
      id: "ap-2",
      action: "gmail.send",
      payload_summary: { to: "ops@partner.example", subject: "Re: corridor cutover window" },
      status: "pending",
      expires_at: ahead(2 * HOUR),
      created_at: ago(25 * MINUTE),
    },
  ];
}

export function previewPrivacyRequests(): PrivacyAccessRequest[] {
  return [
    {
      id: "pr-1",
      workspace_mode: "personal",
      requested_scopes: ["conversations.read", "memory.read"],
      reason: "Investigating a reported data-handling incident on ticket SEC-4471.",
      ticket_reference: "SEC-4471",
      status: "pending",
      expires_at: ahead(20 * HOUR),
      created_at: ago(90 * MINUTE),
    },
  ];
}

export function previewLearning() {
  return {
    isAdmin: true,
    candidates: [
      { id: "lc-1", title: "Corridor cutover runbook", summary: "Steps the ops team follows when moving a corridor between partners.", status: "submitted", sensitive_data_detected: false, created_at: ago(4 * HOUR) },
      { id: "lc-2", title: "Refund policy for delayed transfers", summary: "Customer-facing wording plus the internal escalation threshold.", status: "approved", sensitive_data_detected: false, created_at: ago(2 * DAY) },
      { id: "lc-3", title: "Partner escalation contacts", summary: "Who to call, per partner, outside business hours.", status: "needs_changes", sensitive_data_detected: true, created_at: ago(6 * DAY) },
      { id: "lc-4", title: "KYC exception handling", summary: "When a manual review is required and who signs off.", status: "submitted", sensitive_data_detected: false, created_at: ago(9 * DAY) },
    ],
    releases: [
      { id: "rel-12", version: 12, title: "Refund policy + corridor runbook", status: "active", created_at: ago(1 * DAY) },
      { id: "rel-11", version: 11, title: "Compliance review summaries", status: "retired", created_at: ago(11 * DAY) },
      { id: "rel-10", version: 10, title: "Onboarding checklists", status: "retired", created_at: ago(26 * DAY) },
    ],
  };
}

const COMPANY_BRAIN: HubAgent = {
  browserEnabled: false,
  description: "The shared Stack brain: company knowledge, policy, and approved shared tools. Every employee gets a private conversation with it.",
  id: "company-brain",
  kind: "company_brain",
  name: "Ask Stack",
  ownerLabel: "Stack",
  status: "ready",
  statusDetail: "Shared brain · private conversations",
};

export function previewOfficeAgents(): HubAgent[] {
  return [
    COMPANY_BRAIN,
    { browserEnabled: false, description: "Drafts first-touch replies for the support inbox. Replies stay drafts until a human approves them.", id: "of-1", kind: "company_service", name: "Support Triage", ownerLabel: "Stack", status: "active", statusDetail: "Company service", },
    { browserEnabled: true, description: "Watches partner portals for settlement statements and files them.", id: "of-2", kind: "company_service", name: "Settlement Watcher", ownerLabel: "Stack", status: "active", statusDetail: "Company service", },
    { browserEnabled: false, description: "Turns a corridor spec into the ops checklist the team actually follows.", id: "of-3", kind: "personal_agent", name: "Corridor Planner", ownerLabel: "Shared with you", role: "runner", status: "ready", statusDetail: "Shared workspace", },
    { browserEnabled: false, description: "Summarizes compliance reviews into a one-page brief.", id: "of-4", kind: "personal_agent", name: "Compliance Digest", ownerLabel: "Shared with you", role: "viewer", status: "paused", statusDetail: "Paused by owner", },
  ];
}

export function previewMyAgents(personalRuntimeReady: boolean): HubAgent[] {
  if (!personalRuntimeReady) return [];
  return [
    { browserEnabled: false, description: "Private memory, personal tools, and your own way of working.", id: "my-1", kind: "personal_agent", name: "My Saad", ownerLabel: "Only you", status: "ready", statusDetail: "Runs inside your Personal runtime", },
    { browserEnabled: true, description: "Pulls the weekly numbers and drafts the Monday update.", id: "my-2", kind: "personal_agent", name: "Weekly Report", ownerLabel: "Only you", status: "active", statusDetail: "Browser policy configured", },
    { browserEnabled: false, description: "Reads the support inbox and flags anything that needs you.", id: "my-3", kind: "company_template", name: "Support Triage", ownerLabel: "Installed", status: "needs_auth", statusDetail: "Runs inside your Personal runtime", },
  ];
}

export function previewLibraryTemplates(): HubAgent[] {
  return [
    { browserEnabled: false, description: "Drafts first-touch replies for the support inbox.", id: "tpl-1", kind: "company_template", name: "Support Triage", ownerLabel: "Stack", status: "active", statusDetail: "Published template", },
    { browserEnabled: true, description: "Watches partner portals and files what it finds.", id: "tpl-2", kind: "company_template", name: "Settlement Watcher", ownerLabel: "Stack", status: "active", statusDetail: "Published template", },
    { browserEnabled: false, description: "Turns a meeting transcript into decisions and owners.", id: "tpl-3", kind: "company_template", name: "Meeting Notes", ownerLabel: "Stack", status: "active", statusDetail: "Published template", },
  ];
}

export function previewBrowserControl(personalRuntimeReady: boolean): BrowserControlData {
  if (!personalRuntimeReady) return { agents: [], profiles: [], sessions: [], available: true };
  return {
    available: true,
    agents: [
      { id: "preview-installation-2", agentDefinitionId: "my-2", name: "Weekly Report", enabled: true, allowedDomains: ["portal.example.com", "dashboard.example.com"], maximumActionLevel: 2, allowSharedLiveView: true },
      { id: "preview-installation-3", agentDefinitionId: "my-3", name: "Support Triage", enabled: false, allowedDomains: ["help.example.com"], maximumActionLevel: 1, allowSharedLiveView: false },
    ],
    profiles: [
      { id: "bp-1", displayName: "Partner portal", trustDomain: "portal.example.com", status: "ready", provider: "steel" },
      { id: "bp-2", displayName: "Ops dashboard", trustDomain: "dashboard.example.com", status: "needs_auth", provider: "agent_browser" },
    ],
    sessions: [
      {
        id: "bs-1",
        installationId: "preview-installation-2", agentDefinitionId: "my-2",
        profileId: "bp-1",
        agentName: "Weekly Report",
        domain: "portal.example.com",
        action: "Download September settlement statement",
        status: "completed",
        executionMode: "persistent_profile",
        provider: "agent_browser",
        liveViewReference: null,
        createdAt: ago(3 * HOUR),
        errorMessage: null,
        actions: [
          { id: "ba-1", action: "navigate", args: { url: "https://portal.example.com/reports" }, status: "succeeded", result: { url: "https://portal.example.com/reports", title: "Reports" }, errorMessage: null, createdAt: ago(3 * HOUR + 5 * MINUTE) },
          { id: "ba-2", action: "click", args: { selector: "button#september" }, status: "succeeded", result: { ok: true }, errorMessage: null, createdAt: ago(3 * HOUR + 4 * MINUTE) },
          { id: "ba-3", action: "screenshot", args: {}, status: "succeeded", result: { bytes: PREVIEW_SCREENSHOT_BYTES, format: "jpeg", url: "https://example.com/", screenshot_base64: PREVIEW_SCREENSHOT_BASE64 }, errorMessage: null, createdAt: ago(3 * HOUR + 3 * MINUTE) },
        ],
      },
      { id: "bs-2", installationId: "preview-installation-3", agentDefinitionId: "my-3", profileId: null, agentName: "Support Triage", domain: "help.example.com", action: "Check ticket queue depth", status: "awaiting_approval", executionMode: "ephemeral_safe", provider: "steel", liveViewReference: null, createdAt: ago(20 * MINUTE), errorMessage: null, actions: [] },
      {
        id: "bs-3",
        installationId: "preview-installation-2", agentDefinitionId: "my-2",
        profileId: "bp-2",
        agentName: "Weekly Report",
        domain: "dashboard.example.com",
        action: "Export weekly volume chart",
        status: "failed",
        executionMode: "persistent_profile",
        provider: "agent_browser",
        liveViewReference: null,
        createdAt: ago(1 * DAY),
        errorMessage: "Profile needs re-authorization.",
        actions: [
          { id: "ba-4", action: "navigate", args: { url: "https://dashboard.example.com" }, status: "failed", result: {}, errorMessage: "net::ERR_NAME_NOT_RESOLVED", createdAt: ago(1 * DAY + 2 * MINUTE) },
        ],
      },
    ],
  };
}

/** Kanban rows as the worker mirrors them, including the states worth designing for. */
export function previewAgentTasks(assignee: string): KanbanTask[] {
  const runtimeId = "00000000-0000-4000-8000-0000000000a1";
  const syncedAt = new Date().toISOString();
  return [
    { assignee, attachments: [], blockKind: "needs_input", blockReason: "Two corridors are borderline — which threshold do you want me to use?", completedAt: null, consecutiveFailures: 0, createdAt: ago(40 * MINUTE), id: "t_9f21", lastFailureError: null, lastHeartbeatAt: null, priority: 2, result: null, runtimeId, sessionId: "slack_personal_9f21ab34cd56", startedAt: ago(38 * MINUTE), status: "blocked", syncedAt, title: "Confirm which corridors count as material this week" },
    { assignee, attachments: [], blockKind: null, blockReason: null, completedAt: null, consecutiveFailures: 0, createdAt: ago(12 * MINUTE), id: "t_7c04", lastFailureError: null, lastHeartbeatAt: ago(2 * MINUTE), priority: 1, result: null, runtimeId, sessionId: "hub_personal_ab12cd34ef56_demo", startedAt: ago(11 * MINUTE), status: "running", syncedAt, title: "Collect overnight X and Reddit activity" },
    { assignee, attachments: [], blockKind: null, blockReason: null, completedAt: null, consecutiveFailures: 2, createdAt: ago(3 * HOUR), id: "t_4a88", lastFailureError: "stablecoin-tracker.example.com returned 503 after 3 retries", lastHeartbeatAt: null, priority: 0, result: null, runtimeId, sessionId: null, startedAt: ago(3 * HOUR), status: "ready", syncedAt, title: "Refresh the stablecoin regulator watchlist" },
    { assignee, attachments: [{ name: "pricing-review.md", size: 18_400, modifiedAt: ago(2 * HOUR) }, { name: "corridor-fees.csv", size: 4_210, modifiedAt: ago(2 * HOUR) }], blockKind: null, blockReason: null, completedAt: ago(2 * HOUR), consecutiveFailures: 0, createdAt: ago(5 * HOUR), id: "t_1b53", lastFailureError: null, lastHeartbeatAt: null, priority: 0, result: "## Pricing review\n\nThree corridors are priced below cost after the partner's fee change; the memo proposes a 15 bps floor.", runtimeId, sessionId: "hub_personal_ab12cd34ef56_demo", startedAt: ago(5 * HOUR), status: "done", syncedAt, title: "Review corridor pricing after the partner fee change" },
    // A recurring job: the same title every morning, folded into one Routines row.
    ...[0, 1, 2, 3, 4, 5].map((day) => ({
      assignee, attachments: day === 0 ? [{ name: "digest.md", size: 9_100, modifiedAt: ago(6 * HOUR) }] : [], blockKind: null, blockReason: null,
      completedAt: ago(day * DAY + 6 * HOUR), consecutiveFailures: day === 3 ? 1 : 0, createdAt: ago(day * DAY + 7 * HOUR),
      id: `t_dg${day}`, lastFailureError: day === 3 ? "X API rate-limited; 4 of 6 sources covered" : null, lastHeartbeatAt: null, priority: 0,
      result: "8 items, 3 primary sources", runtimeId, sessionId: null, startedAt: ago(day * DAY + 7 * HOUR), status: "done" as const, syncedAt,
      title: "Daily fintech digest",
    })),
  ];
}

export function previewDeliveredProjects(variant: PreviewVariant) {
  if (variant !== "ready") return [];
  return [
    { id: "aaaaaaaa-0000-4000-8000-000000000001", messageCount: 12, ownerLabel: "amina@example.com", redactionApplied: true, sensitiveDataDetected: true, sharedAt: ago(2 * HOUR), sourceWorkspaceMode: "personal" as const, title: "Lagos corridor cutover — what we agreed" },
    { id: "aaaaaaaa-0000-4000-8000-000000000002", messageCount: 5, ownerLabel: "dan@example.com", redactionApplied: false, sensitiveDataDetected: false, sharedAt: ago(2 * DAY), sourceWorkspaceMode: "company" as const, title: "Refund wording for delayed transfers" },
  ];
}

export function previewCompanyProjects(variant: PreviewVariant) {
  if (variant !== "ready") return [];
  return [
    { id: "aaaaaaaa-0000-4000-8000-000000000003", messageCount: 24, ownerLabel: "amina@example.com", redactionApplied: false, sensitiveDataDetected: false, sharedAt: ago(6 * HOUR), sourceWorkspaceMode: "company" as const, title: "Q3 compliance review — full walkthrough" },
    { id: "aaaaaaaa-0000-4000-8000-000000000004", messageCount: 9, ownerLabel: "dan@example.com", redactionApplied: true, sensitiveDataDetected: true, sharedAt: ago(3 * DAY), sourceWorkspaceMode: "personal" as const, title: "Partner onboarding checklist we actually use" },
    { id: "aaaaaaaa-0000-4000-8000-000000000005", messageCount: 17, ownerLabel: "preview@example.com", redactionApplied: false, sensitiveDataDetected: false, sharedAt: ago(8 * DAY), sourceWorkspaceMode: "company" as const, title: "Settlement fee models compared" },
  ];
}

const PREVIEW_PROJECT_TRANSCRIPT = [
  { role: "user" as const, content: "We are moving the Lagos corridor to the new partner on the 14th. What breaks?" },
  { role: "assistant" as const, content: "Three things, in the order they will bite you:\n\n1. **Settlement cutoff.** The current partner closes at 16:00 WAT; the new one at 14:30. Anything queued after 14:30 on the 14th lands the next business day.\n2. **Reference format.** They reject references longer than 16 characters. Roughly 4% of last month's volume would have bounced.\n3. **Refund path.** Their reversal window is 5 days, not 10. The published policy says 10." },
  { role: "user" as const, content: "The refund one is the problem. What do we tell customers?" },
  { role: "assistant" as const, content: "Two options, and they are genuinely different commitments:\n\n- **Match their window.** Update the policy to 5 days for this corridor. Honest, and cheap to operate.\n- **Absorb the gap.** Keep saying 10 days and cover days 6-10 yourself. Better for customers, and it costs whatever the tail volume is.\n\nYou need the tail number before deciding. I can pull it if you connect the settlement export." },
];

export function previewSharedProject(projectId: string) {
  const all = [...previewDeliveredProjects("ready"), ...previewCompanyProjects("ready")];
  const summary = all.find((project) => project.id === projectId);
  if (!summary) return null;
  return {
    ...summary,
    messages: PREVIEW_PROJECT_TRANSCRIPT.slice(0, Math.max(2, Math.min(summary.messageCount, 4)))
      .map((message, index) => ({ ...message, id: `${projectId}-${index}` })),
  };
}

// A transcript for the share dialog to scan. Message 3 deliberately carries a
// token-shaped string so the redaction warning path is reviewable in preview —
// the whole point of preview mode is that UI states can be reached on a laptop.
export function previewConversationMessages(conversationId: string) {
  return [
    { content: "Can you pull the settlement export for the Lagos corridor?", id: `${conversationId}-0`, role: "user" as const },
    { content: "I can once the connector is authorized. Which account should I use — Work or Personal?", id: `${conversationId}-1`, role: "assistant" as const },
    { content: "Work. Here is the sandbox key so you can test: " + "sk_" + "test_4eC39HqLyjWDarjtT1zdp7dc" + " — ping ops@partner.example if it 401s.", id: `${conversationId}-2`, role: "user" as const },
    { content: "Got it. I will not store that key; it stays in the runtime's private env. Running the export now.", id: `${conversationId}-3`, role: "assistant" as const },
  ];
}

/** A job hunt mid-flight: a run that just finished, applications spread across
 *  every column, and the evidence a submitted application carries. */
export function previewJobHunt(): JobHuntData {
  const posting = (
    id: string,
    company: string,
    title: string,
    vendor: string,
    location: string,
    discovered: number,
  ) => ({
    applyEmail: null,
    applyUrl: `https://boards.example.com/${company.toLowerCase()}/${id}/apply`,
    atsVendor: vendor,
    company,
    compensation: "$180k – $220k",
    discoveredAt: ago(discovered),
    id: `posting-${id}`,
    jdText:
      `We are looking for a ${title} to own the reliability of our payments platform. ` +
      "You will design services end to end, work directly with the teams that depend on them, " +
      "and set the bar for how we operate in production.\n\n" +
      "Requirements: 6+ years building backend systems, deep familiarity with distributed " +
      "systems and Postgres, and a track record of shipping to real users.",
    location,
    postedAt: ago(discovered + 2 * DAY),
    title,
    url: `https://boards.example.com/${company.toLowerCase()}/${id}`,
  });

  return {
    available: true,
    profile: {
      answerBank: {
        work_authorization: "Yes, authorized to work in the US",
        requires_sponsorship: "No",
        notice_period: "4 weeks",
        salary_expectation: "$200,000 base",
        eeo_gender: "Decline to self-identify",
      },
      autoApply: true,
      baseResumeFilename: "alex-resume.pdf",
      baseResumeMarkdown:
        "# Alex Rivera\n\nStaff engineer, payments infrastructure.\n\n## Experience\n\n" +
        "**Hawala** — Founding engineer, 2023–present\n- Built the agent runtime behind Hermes.\n",
      baseResumeUpdatedAt: ago(6 * DAY),
      contactEmail: "alex@example.com",
      contactPhone: "+1 555 0100",
      coverLetterNotes: "Direct, specific, no superlatives. Lead with the payments work.",
      criteria: {
        excludeCompanies: ["Contoso"],
        keywords: ["payments", "infrastructure", "distributed systems"],
        locations: ["San Francisco", "Remote (US)"],
        minBaseComp: 180000,
        remote: "any",
        seniority: ["staff", "senior"],
        titles: ["Staff Software Engineer", "Backend Engineer"],
      },
      dailyCap: 10,
      followUpAfterDays: 7,
      fullName: "Alex Rivera",
      id: "profile-1",
      maxFollowUps: 2,
      scoreThreshold: 72,
    },
    sources: [
      { atsVendor: "greenhouse", boardSlug: "northwind", companyName: "Northwind", enabled: true, id: "src-1", lastCheckedAt: ago(2 * HOUR), lastError: null },
      { atsVendor: "lever", boardSlug: "fabrikam", companyName: "Fabrikam", enabled: true, id: "src-2", lastCheckedAt: ago(2 * HOUR), lastError: null },
      { atsVendor: "ashby", boardSlug: "tailspin", companyName: "Tailspin", enabled: true, id: "src-3", lastCheckedAt: ago(2 * HOUR), lastError: null },
      { atsVendor: "greenhouse", boardSlug: "contoso", companyName: "Contoso", enabled: false, id: "src-4", lastCheckedAt: ago(9 * DAY), lastError: "Board returned 404 — the slug may have changed.", },
    ],
    applications: [
      {
        appliedAt: null, appliedVia: null, coverLetter: null, createdAt: ago(2 * HOUR),
        error: null, evidence: {}, followUpAt: null, followUpCount: 0, id: "app-1",
        lastReplyAt: null, matchScore: null, ownerNote: null,
        posting: posting("1041", "Tailspin", "Staff Software Engineer", "ashby", "Remote (US)", 2 * HOUR),
        scoreRationale: null, skipReason: null, status: "discovered",
        tailoredResumeMarkdown: null, updatedAt: ago(2 * HOUR),
      },
      {
        appliedAt: null, appliedVia: null, coverLetter: null, createdAt: ago(3 * HOUR),
        error: null, evidence: {}, followUpAt: null, followUpCount: 0, id: "app-2",
        lastReplyAt: null, matchScore: 81, ownerNote: null,
        posting: posting("2277", "Northwind", "Backend Engineer, Payments", "greenhouse", "San Francisco", 3 * HOUR),
        scoreRationale:
          "Payments infrastructure is the core of the role and the core of the resume. " +
          "Postgres and distributed systems both appear in the last two roles. " +
          "Gap: they ask for Kubernetes ownership, which the resume only mentions in passing.",
        skipReason: null, status: "ready",
        tailoredResumeMarkdown:
          "# Alex Rivera\n\nBackend engineer, payments infrastructure.\n\n## Experience\n\n" +
          "**Hawala** — Founding engineer, 2023–present\n" +
          "- Built and ran the payment settlement path end to end on Postgres.\n",
        updatedAt: ago(40 * MINUTE),
      },
      {
        appliedAt: ago(1 * DAY), appliedVia: "ats_form", coverLetter: "Dear Fabrikam team,\n\nI have spent the last three years on payment settlement…",
        createdAt: ago(1 * DAY + 2 * HOUR), error: null,
        evidence: { screenshot: "/evidence/app-3/confirmation.png", browser_session_id: "bs-9912", confirmation_text: "Thanks for applying to Fabrikam" },
        followUpAt: ahead(6 * DAY), followUpCount: 0, id: "app-3", lastReplyAt: null,
        matchScore: 88, ownerNote: null,
        posting: posting("3390", "Fabrikam", "Senior Backend Engineer", "lever", "Remote (US)", 1 * DAY + 2 * HOUR),
        scoreRationale: "Nearly a direct match: payments, Postgres, and a small platform team.",
        skipReason: null, status: "applied",
        tailoredResumeMarkdown: "# Alex Rivera\n\nSenior backend engineer, payments.\n",
        updatedAt: ago(1 * DAY),
      },
      {
        appliedAt: ago(9 * DAY), appliedVia: "email", coverLetter: "Dear hiring team,…",
        createdAt: ago(10 * DAY), error: null,
        evidence: { gmail_message_id: "18f2c1a9d0", gmail_thread_id: "18f2c1a9d0" },
        followUpAt: null, followUpCount: 1, id: "app-4", lastReplyAt: ago(2 * DAY),
        matchScore: 84, ownerNote: "Recruiter screen booked for Thursday.",
        posting: posting("4412", "Northwind", "Staff Engineer, Platform", "greenhouse", "San Francisco", 10 * DAY),
        scoreRationale: "Platform ownership matches; comp band is above the floor.",
        skipReason: null, status: "interview",
        tailoredResumeMarkdown: "# Alex Rivera\n\nStaff engineer, platform.\n",
        updatedAt: ago(2 * DAY),
      },
      {
        appliedAt: null, appliedVia: null, coverLetter: null, createdAt: ago(5 * HOUR),
        error: null, evidence: {}, followUpAt: null, followUpCount: 0, id: "app-5",
        lastReplyAt: null, matchScore: 41, ownerNote: null,
        posting: posting("5501", "Tailspin", "Engineering Manager", "ashby", "New York", 5 * HOUR),
        scoreRationale: "A management role; the resume is entirely individual contributor.",
        skipReason: "Below the 72 threshold — scored 41.", status: "skipped",
        tailoredResumeMarkdown: null, updatedAt: ago(5 * HOUR),
      },
      {
        appliedAt: null, appliedVia: null, coverLetter: null, createdAt: ago(2 * DAY),
        error: "The application form asked for a portfolio URL that is not in the answer bank.",
        evidence: { browser_session_id: "bs-9840", screenshot: "/evidence/app-6/blocked.png" },
        followUpAt: null, followUpCount: 0, id: "app-6", lastReplyAt: null,
        matchScore: 76, ownerNote: null,
        posting: posting("6620", "Fabrikam", "Infrastructure Engineer", "lever", "Remote (US)", 2 * DAY),
        scoreRationale: "Infrastructure focus lines up; less payments-specific than the others.",
        skipReason: null, status: "failed",
        tailoredResumeMarkdown: "# Alex Rivera\n\nInfrastructure engineer.\n",
        updatedAt: ago(2 * DAY),
      },
    ],
    events: [
      { applicationId: "app-3", createdAt: ago(1 * DAY), detail: { url: "https://boards.example.com/fabrikam/3390/apply" }, id: "ev-1", kind: "applied", summary: "Submitted the ATS form and captured the confirmation screen." },
      { applicationId: "app-3", createdAt: ago(1 * DAY + 3 * MINUTE), detail: { fields: 11 }, id: "ev-2", kind: "form_filled", summary: "Filled 11 fields from the answer bank; no unknown required questions." },
      { applicationId: "app-2", createdAt: ago(40 * MINUTE), detail: { score: 81 }, id: "ev-3", kind: "tailored", summary: "Rewrote the summary and reordered bullets around payments settlement." },
      { applicationId: "app-6", createdAt: ago(2 * DAY), detail: { missing_field: "portfolio_url" }, id: "ev-4", kind: "failed", summary: "Stopped before submitting: a required question had no answer on file." },
      { applicationId: "app-5", createdAt: ago(5 * HOUR), detail: { score: 41, threshold: 72 }, id: "ev-5", kind: "skipped", summary: "Scored below the threshold, so nothing was tailored or sent." },
    ],
    runs: [
      { counts: { discovered: 24, scored: 24, tailored: 3, applied: 2, skipped: 19, failed: 0 }, createdAt: ago(2 * HOUR), dryRun: false, error: null, finishedAt: ago(2 * HOUR - 9 * MINUTE), id: "run-1", progress: { note: "Finished" }, stage: "finished", startedAt: ago(2 * HOUR), status: "done", trigger: "scheduled" },
      { counts: { discovered: 31, scored: 31, tailored: 4, applied: 3, skipped: 27, failed: 1 }, createdAt: ago(1 * DAY + 2 * HOUR), dryRun: false, error: null, finishedAt: ago(1 * DAY + 1 * HOUR), id: "run-2", progress: {}, stage: "finished", startedAt: ago(1 * DAY + 2 * HOUR), status: "done", trigger: "scheduled" },
      { counts: { discovered: 18, scored: 18, tailored: 2, applied: 0, skipped: 16, failed: 0 }, createdAt: ago(3 * DAY), dryRun: true, error: null, finishedAt: ago(3 * DAY - 20 * MINUTE), id: "run-3", progress: {}, stage: "finished", startedAt: ago(3 * DAY), status: "done", trigger: "manual" },
    ],
  };
}
