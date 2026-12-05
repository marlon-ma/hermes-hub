// Human-facing labels for runtime tool events. Runtime names are untrusted
// strings and must stay text-only at the render boundary.
const TOOL_LABELS: Record<string, string> = {
  cronjob: "Adjusting a schedule",
  list_agents: "Checking your agents",
  register_agent: "Registering the agent",
  skill_manage: "Updating agent skills",
  skill_view: "Reading an agent's definition",
  web_search: "Searching the web",
  web_extract: "Reading the web",
};

export function humanizeTool(name: string): string {
  if (/(?:^|[_.-])browser_request_session$/.test(name)) return "Requesting a browser session";
  if (/(?:^|[_.-])browser_execute$/.test(name)) return "Operating the browser";
  if (/(?:^|[_.-])browser_status$/.test(name)) return "Checking browser progress";
  if (name in TOOL_LABELS) return TOOL_LABELS[name];
  if (name.toLowerCase().startsWith("mcp__exa__")) return "Researching with Agent Reach";
  if (name.startsWith("kanban_")) return "Working the task board";
  return `Using ${name.replace(/_/g, " ")}`;
}

const SOURCE_CHIP_RULES: Array<{ test: (name: string) => boolean; label: string }> = [
  { test: (name) => name.includes("brain-search") || name.includes("brain_search"), label: "Company Brain" },
  { test: (name) => name.startsWith("intercom"), label: "Intercom" },
  { test: (name) => name.includes("hawala-sql") || name.includes("hawala_sql"), label: "Stack data" },
  {
    test: (name) =>
      name.startsWith("exa")
      || name.startsWith("mcp__exa__")
      || name === "web_search"
      || name === "web_extract",
    label: "Web research",
  },
  { test: (name) => name.startsWith("notion"), label: "Notion" },
  { test: (name) => name.startsWith("github"), label: "GitHub" },
];

/** Sources consulted, never "quoted": tool results are not persisted in Hub. */
export function sourcesConsulted(events: Array<{ name: string }> | undefined): string[] {
  if (!events || events.length === 0) return [];
  const labels: string[] = [];
  for (const event of events) {
    const rule = SOURCE_CHIP_RULES.find((candidate) => candidate.test(event.name.toLowerCase()));
    if (rule && !labels.includes(rule.label)) labels.push(rule.label);
  }
  return labels;
}
