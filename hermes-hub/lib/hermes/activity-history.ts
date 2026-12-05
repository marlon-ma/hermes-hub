// History is a work log, not a raw audit stream. The filter maps to event_type
// prefixes so future event kinds land in a bucket without a code change.
export const historyFilters = [
  { label: "All", value: "all", matches: null },
  { label: "Approvals", value: "approvals", matches: ["approval.", "personal.action.", "privacy."] },
  { label: "Tasks", value: "tasks", matches: ["task."] },
  { label: "Connectors", value: "connectors", matches: ["connector."] },
  { label: "Runtime", value: "runtime", matches: ["runtime."] },
  { label: "Memory", value: "memory", matches: ["memory.", "import."] },
  { label: "Skills", value: "skills", matches: ["skills."] },
  { label: "Channels", value: "channels", matches: ["channel.", "trigger."] },
  { label: "Browser", value: "browser", matches: ["browser."] },
] as const satisfies readonly { label: string; value: string; matches: readonly string[] | null }[];

// Human copy for the known rails; anything unknown falls back to the generic
// prettifier below rather than leaking the raw event name.
export function describeActivityEvent(eventType: string, metadata: unknown): { title: string; detail: string } | null {
  const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};
  const resolver = meta.resolver === "slack" ? "from Slack" : "from the Hub";
  if (eventType.startsWith("task.")) {
    const titles: Record<string, string> = {
      "task.created": "Created a task",
      "task.commented": "Commented on a task",
      "task.unblocked": "Unblocked a task",
      "task.archived": "Archived a task",
      "task.specified": "Promoted a triage card",
      "task.run_finished": "Task run finished",
      "task.run_failed": "Task run failed",
    };
    return {
      title: titles[eventType] ?? "Task event",
      detail: `Durable board work · ${resolver}`,
    };
  }
  if (eventType.startsWith("skills.")) {
    return {
      title: eventType === "skills.installed" ? "Installed a skill" : "Changed a skill toggle",
      detail: "Personal runtime inventory",
    };
  }
  if (eventType.startsWith("memory.") || eventType.startsWith("import.")) {
    return {
      title: eventType.includes("import") ? "Imported chat history" : "Memory curated",
      detail: typeof meta.provider === "string" ? String(meta.provider) : "Know Yourself",
    };
  }
  if (eventType.startsWith("channel.")) {
    return {
      title: eventType === "channel.connected" ? "Connected a messaging channel" : "Disconnected a messaging channel",
      detail: "Messaging surface · " + (typeof meta.platform === "string" ? String(meta.platform) : "Saad"),
    };
  }
  if (eventType.startsWith("trigger.")) {
    return { title: "Trigger fired", detail: "Event woke Saad" };
  }
  if (eventType.startsWith("browser.")) {
    return {
      title: eventType === "browser.session_started" ? "Browser session started" : "Browser session event",
      detail: "Isolated identity · " + (typeof meta.domain === "string" ? String(meta.domain) : "agent tool"),
    };
  }
  if (eventType.startsWith("privacy.")) {
    return { title: "Privacy access request", detail: "Human judgment · " + resolver };
  }
  switch (eventType) {
    case "personal.action.requested":
      return { title: "Requested confirmation for an action", detail: "Confirmation requested by your agent" };
    case "approval.approved":
      return { title: "Approved a protected action", detail: `One-tap approval · ${resolver}` };
    case "approval.denied":
      return { title: "Denied a protected action", detail: `One-tap approval · ${resolver}` };
    case "connector.connected":
      return { title: "Connected Google Workspace", detail: "Authorization completed" };
    case "connector.authorize_started":
      return { title: "Started connecting Google Workspace", detail: "Consent screen opened" };
    case "connector.revoked":
      return { title: "Disconnected a Google account", detail: "Tokens revoked" };
    case "runtime.provisioned":
      return { title: "Your Saad was provisioned", detail: "Personal runtime ready" };
    case "runtime.provision_failed":
      return { title: "Saad provisioning failed", detail: String(meta.code ?? "See system status") };
    case "runtime.retired":
      return { title: "A runtime was retired", detail: "Offboarding completed" };
    case "runtime.config_applied":
      return { title: "Runtime configuration applied", detail: "Config baseline updated" };
    default:
      return null;
  }
}

// Keep audit destinations aligned with the current management routes.
export function activityEventHref(eventType: string): string | null {
  if (eventType.startsWith("privacy.")) return "/settings/access";
  if (eventType.startsWith("approval.") || eventType.startsWith("personal.action.")) return "/home?workspace=personal&review=approvals";
  if (eventType.startsWith("task.")) return "/tasks";
  if (eventType.startsWith("connector.")) return "/connections";
  if (eventType.startsWith("browser.")) return "/browser";
  if (eventType.startsWith("skills.")) return "/skills";
  if (eventType.startsWith("memory.") || eventType.startsWith("import.")) return "/memory";
  if (eventType.startsWith("channel.") || eventType.startsWith("trigger.")) return "/settings";
  return null;
}
