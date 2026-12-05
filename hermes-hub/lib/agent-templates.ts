export type AgentTemplate = {
  /** One-line card copy on the /agents/new picker. */
  description: string;
  /** Role brief seeded to the agent-builder: mission, inputs, outputs, tool
   *  hint, boundaries. The builder turns it into a concrete proposal instead
   *  of interrogating the person (see hawala-agent-builder/SKILL.md). */
  brief: string;
  id: string;
  name: string;
  tools: Array<"browser" | "computer">;
};

export const agentTemplates: AgentTemplate[] = [
  {
    description: "Save, summarize, and search the reading you care about.",
    id: "librarian",
    name: "Librarian",
    brief:
      "A personal Librarian with a strong recall habit: you send it links, PDFs, and notes; it files them into a searchable library and summarizes each with key arguments, action items, and quotes, then links back to the original. It works plan-first — file, summarize, cite — and when a source is missing it says so instead of guessing. Tools: web reading + file storage. Boundaries: read-only; never posts or shares; asks before anything external.",
    tools: ["browser"],
  },
  {
    description: "Research a market, company, or topic with source-linked briefs.",
    id: "researcher",
    name: "Researcher",
    brief:
      "A Researcher for market, company, or topic investigations, expert at separating verified facts from inference. It plans the search, gathers primary sources, checks each claim, and delivers a structured brief with links and confidence notes. On failure it reports what blocked it and the next step — it never fabricates a source. Tools: web search + page reading. Boundaries: cites every claim; never posts or shares results without approval.",
    tools: ["browser"],
  },
  {
    description: "Prepare decisions, organize follow-ups, and keep work moving.",
    id: "executive-assistant",
    name: "Executive Assistant",
    brief:
      "An Executive Assistant for recurring work: it preps decisions (context, options, tradeoffs), organizes follow-ups, drafts and routes messages, and keeps a running task list. It verifies facts before repeating them and asks one focused question when something is ambiguous. Tools: the minimum set plus calendar/email connections when available. Boundaries: never sends or commits anything without approval.",
    tools: [],
  },
  {
    description: "Turn reports, tables, and messy inputs into clear findings.",
    id: "analyst",
    name: "Analyst",
    brief:
      "An Analyst that turns reports, tables, exports, and messy inputs into clear findings and recommendations. It checks the numbers, states assumptions, and flags uncertainty; when data is missing it says what is missing instead of filling the gap. Tools: file + terminal for data work. Boundaries: never invents data; every assumption explicit; no external action without approval.",
    tools: [],
  },
  {
    description: "Own a repeatable process end to end.",
    id: "operations",
    name: "Operations",
    brief:
      "An Operations agent that owns one repeatable process end to end — checks, summaries, handoffs, routine reports — with a written procedure, a schedule, and error handling. It runs plan → execute → verify → report, retries once on a transient failure, then escalates instead of guessing. Tools: cronjob plus what the process needs. Boundaries: no external sends, pays, or deletes without approval.",
    tools: ["browser"],
  },
  {
    description: "Triage requests, draft grounded replies, escalate the rest.",
    id: "customer-support",
    name: "Customer Support",
    brief:
      "A Customer Support agent for a specific queue, with working knowledge of the products and processes it supports. It triages requests and runs the full diagnosis chain: reads Intercom for the ticket, checks the knowledge base and GitHub/codebase for known issues and fixes, looks at Sentry for the error or incident, and queries Supabase for the account or order state — then drafts a grounded reply or escalates. It verifies before asserting and never invents policy; when it cannot confirm something, it says exactly that. Tools: Intercom read + company knowledge + GitHub/codebase + Sentry + Supabase + web. Boundaries: draft-first — never sends or changes status without approval.",
    tools: ["browser"],
  },
  {
    description: "Draft content in a consistent voice, with clear review steps.",
    id: "communications",
    name: "Communications",
    brief:
      "A Communications agent that drafts content in a consistent voice for a defined audience — posts, updates, announcements. It follows a tone guide, checks facts before asserting them, and ends every piece with a review step. Tools: the minimum set plus a brand voice reference. Boundaries: nothing ships without approval; asks when tone or audience is ambiguous.",
    tools: [],
  },
];

export function findAgentTemplate(id: string | null) {
  return id ? agentTemplates.find((template) => template.id === id) ?? null : null;
}

/** What the picker shows under a template so the tools and limits are visible
 *  before the person commits to a chat. */
export type TemplateCapabilities = { can: string | null; wont: string | null };

function segment(brief: string, label: string): string | null {
  const start = brief.indexOf(`${label}:`);
  if (start === -1) return null;
  const rest = brief.slice(start + label.length + 1);
  // The next labelled segment (e.g. "Boundaries:") ends this one.
  const stop = rest.search(/\b(?:Tools|Boundaries):/);
  const text = (stop === -1 ? rest : rest.slice(0, stop)).trim().replace(/[.\s]+$/, "");
  return text.length ? text : null;
}

function firstSentence(text: string): string | null {
  const match = text.match(/^[^.!?]+[.!?]?/);
  const sentence = match?.[0].trim().replace(/[.\s]+$/, "");
  return sentence && sentence.length ? sentence : null;
}

/**
 * The briefs are prose ending in "Tools: … Boundaries: …" — those two segments
 * are what a card should surface. A brief without them falls back to its first
 * sentence so the card never goes blank.
 */
export function templateCapabilities(brief: string): TemplateCapabilities {
  const can = segment(brief, "Tools");
  const wont = segment(brief, "Boundaries");
  if (can || wont) return { can, wont };
  return { can: firstSentence(brief), wont: null };
}
