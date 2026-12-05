export const agents = [
  { name: "Research", role: "Finds signal and prepares briefs", status: "Working", tools: 4, glow: "var(--orb-two)" },
  { name: "Product", role: "Turns ideas into clear plans", status: "Ready", tools: 3, glow: "var(--orb-three)" },
  { name: "Email", role: "Drafts with your voice", status: "Needs setup", tools: 1, glow: "var(--orb-one)" },
] as const;

export const connections = {
  models: [
    { name: "OpenAI", mark: "O", description: "Codex and reasoning models", state: "Connected", detail: "GPT-5.4 · Default" },
    { name: "Claude", mark: "C", description: "Anthropic reasoning models", state: "Connect", detail: "Inference only" },
    { name: "Gemini", mark: "G", description: "Google multimodal models", state: "Connect", detail: "Inference only" },
    { name: "OpenRouter", mark: "R", description: "Model routing and fallbacks", state: "Connect", detail: "Optional" },
  ],
  tools: [
    { name: "Gmail", mark: "M", description: "Search mail and create drafts", state: "Connected", detail: "Read · Draft" },
    { name: "Google Drive", mark: "D", description: "Find authorized work files", state: "Connected", detail: "Read only" },
    { name: "Calendar", mark: "31", description: "View availability and events", state: "Connect", detail: "Read only" },
    { name: "Notion", mark: "N", description: "Search pages shared with Saad", state: "Connect", detail: "Selected pages" },
    { name: "GitHub", mark: "GH", description: "Work with repositories and pull requests", state: "Connect", detail: "Per repository" },
    { name: "Slack", mark: "S", description: "Talk to the same Saad in Slack", state: "Connected", detail: "Stack workspace" },
  ],
} as const;

export const approvals = [
  { title: "Send product follow-up", agent: "Email agent", detail: "To alex@partner.com · Draft ready", risk: "External message", expires: "12 min" },
  { title: "Create GitHub pull request", agent: "Product agent", detail: "hawala/mobile · 6 files changed", risk: "Repository write", expires: "28 min" },
] as const;

export const activities = [
  { title: "Research agent completed a brief", detail: "Stack rewards competitive scan · 8 sources", time: "4 min ago" },
  { title: "Gmail connection used", detail: "Searched 14 messages · no content retained", time: "18 min ago" },
  { title: "A memory suggestion was dismissed", detail: "Preference · writing tone", time: "1 hour ago" },
  { title: "Slack identity verified", detail: "Stack workspace · immutable user ID", time: "Yesterday" },
] as const;
