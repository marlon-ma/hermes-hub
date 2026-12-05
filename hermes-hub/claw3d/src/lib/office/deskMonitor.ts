import {
  buildAgentChatItems,
  type AgentChatItem,
} from "@/features/agents/components/chatItems";
import type { AgentState } from "@/features/agents/state/store";
import { parseToolMarkdown } from "@/lib/text/message-extract";

export type OfficeDeskMonitorMode =
  | "coding"
  | "browser"
  | "waiting"
  | "idle"
  | "error";

export type OfficeDeskMonitorEntry = {
  kind: "user" | "assistant" | "thinking" | "tool";
  text: string;
  live?: boolean;
};

/**
 * Where the screen content came from: "tool-telemetry" when the mode was
 * derived from real tool events forwarded on the agent stream (the adapter's
 * OFFICE_UNIFIED tool frames, or any openclaw gateway), "reconstructed" when
 * it is the regex inference over chat text. The immersive monitor shows its
 * "Reconstructed from activity" caption only for the latter.
 */
export type OfficeDeskMonitorSource = "tool-telemetry" | "reconstructed";

export type OfficeDeskMonitor = {
  agentId: string;
  agentName: string;
  mode: OfficeDeskMonitorMode;
  source: OfficeDeskMonitorSource;
  title: string;
  subtitle: string;
  browserUrl: string | null;
  updatedAt: number | null;
  live: boolean;
  entries: OfficeDeskMonitorEntry[];
  editor: {
    fileName: string;
    language: string;
    lines: string[];
    terminalLines: string[];
    cursorLine: number;
    cursorColumn: number;
  } | null;
};

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const DOMAIN_RE =
  /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s<>"'`]*)?\b/gi;
const PATH_RE =
  /(?:^|[\s("'`])((?:src|app|components|pages|lib|tests|server|scripts)\/[^\s)"'`]+?\.(?:ts|tsx|js|jsx|html|css|json|md))/g;
const CODE_FENCE_RE = /```([a-z0-9_+-]+)?\n([\s\S]*?)```/i;
const BROWSER_KEYWORD_RE =
  /\b(browser|navigate|snapshot|screenshot|tab|click|console|cookies|storage|page|url)\b/i;
const BROWSER_INTENT_RE =
  /\b(browse|inspect|visit|navigate|open|go to|website|site|page)\b/i;
const MONITOR_HISTORY_LINE_LIMIT = 160;
const MONITOR_BROWSER_SCAN_ENTRY_LIMIT = 18;
const MONITOR_TOOL_SCAN_ITEM_LIMIT = 18;

// Tool-name families for real telemetry (tool markdown entries carry the
// gateway's actual tool names, e.g. "browser.navigate" or "edit_file").
// Names are tokenized on separators because \b does not break snake_case.
const BROWSER_TOOL_NAME_TOKENS = new Set([
  "browser",
  "playwright",
  "puppeteer",
  "navigate",
  "goto",
  "screenshot",
  "webpage",
  "web",
  "url",
]);
const FILE_TOOL_NAME_TOKENS = new Set([
  "edit",
  "write",
  "read",
  "file",
  "files",
  "fs",
  "patch",
  "create",
  "replace",
  "notebook",
  "save",
]);

const toolNameTokens = (name: string): string[] =>
  name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

const isBrowserToolName = (name: string): boolean =>
  toolNameTokens(name).some((token) => BROWSER_TOOL_NAME_TOKENS.has(token));

const isFileToolName = (name: string): boolean =>
  toolNameTokens(name).some((token) => FILE_TOOL_NAME_TOKENS.has(token));
const ARG_URL_KEYS = ["url", "href", "targetUrl", "target_url", "link"] as const;
const ARG_PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "file",
  "filename",
  "file_name",
  "target_file",
  "targetFile",
  "notebook_path",
] as const;
// Looser than PATH_RE: telemetry paths are real arguments, not prose, so any
// slash-joined token with an extension counts (absolute paths included).
const TELEMETRY_FILE_PATH_RE =
  /(?:^|[\s"'`(=:])((?:\/|~\/|\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z0-9]{1,8})(?=$|[\s"'`),])/;

const extractUrls = (value: string): string[] => {
  const matches = value.match(URL_RE);
  return matches ? matches.map((entry) => entry.trim()) : [];
};

const normalizeBrowserUrl = (value: string): string | null => {
  const trimmed = value.trim().replace(/[.,;!?]+$/g, "");
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (!trimmed.includes(".") || /\s/.test(trimmed)) return null;
  return `https://${trimmed}`;
};

const extractDomains = (value: string): string[] => {
  const matches = value.match(DOMAIN_RE);
  return matches ? matches.map((entry) => entry.trim()) : [];
};

const extractPath = (value: string): string | null => {
  const match = value.match(PATH_RE);
  if (!match || match.length === 0) return null;
  const last = match[match.length - 1];
  if (!last) return null;
  return last.trim().replace(/^[\s("'`]+/, "");
};

const normalizeEntryText = (text: string): string => {
  return text.replace(/\s+/g, " ").trim();
};

const flattenMonitorEntry = (item: AgentChatItem): OfficeDeskMonitorEntry | null => {
  const text =
    item.kind === "tool"
      ? (() => {
          const parsed = parseToolMarkdown(item.text);
          const body = parsed.body.trim();
          return normalizeEntryText(body ? `${parsed.label}: ${body}` : parsed.label);
        })()
      : normalizeEntryText(item.text);
  if (!text) return null;
  return {
    kind: item.kind,
    text,
    ...("live" in item && item.live ? { live: true } : {}),
  };
};

// Real screen telemetry parsed from tool markdown entries. Tool lines only
// ever enter outputLines from actual gateway tool events (agent-stream tool
// frames, or tool rows in synced history) — the regex reconstruction below
// never fabricates them — so their presence means the screen can show what
// the agent is really doing.
type DeskToolTelemetry = {
  toolName: string;
  browserUrl: string | null;
  filePath: string | null;
};

const firstStringField = (
  record: Record<string, unknown> | null,
  keys: readonly string[],
): string | null => {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
};

const parseToolArgsRecord = (body: string): Record<string, unknown> | null => {
  const fence = body.match(CODE_FENCE_RE);
  const raw = fence?.[2]?.trim();
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const parseToolTelemetryItem = (
  text: string,
): { toolName: string; url: string | null; filePath: string | null } => {
  const parsed = parseToolMarkdown(text);
  // The label is "name" or "name (callId)" — the id suffix is transport detail.
  const toolName = parsed.label.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const args = parseToolArgsRecord(parsed.body);
  const url = normalizeBrowserUrl(
    firstStringField(args, ARG_URL_KEYS) ?? extractUrls(parsed.body)[0] ?? "",
  );
  const filePath =
    firstStringField(args, ARG_PATH_KEYS) ??
    extractPath(parsed.body) ??
    parsed.body.match(TELEMETRY_FILE_PATH_RE)?.[1] ??
    null;
  return { toolName, url, filePath };
};

const deriveToolTelemetry = (items: AgentChatItem[]): DeskToolTelemetry | null => {
  const toolItems = items
    .filter((item): item is Extract<AgentChatItem, { kind: "tool" }> => item.kind === "tool")
    .slice(-MONITOR_TOOL_SCAN_ITEM_LIMIT);
  const newestItem = toolItems[toolItems.length - 1];
  if (!newestItem) return null;
  const newest = parseToolTelemetryItem(newestItem.text);
  if (!newest.toolName) return null;
  let browserUrl = newest.url;
  let filePath = newest.filePath;
  // The newest event decides the screen; older events in the same tool family
  // only backfill the detail it did not repeat (a snapshot after a navigate
  // still knows the page, a lint result after an edit still knows the file).
  const newestIsBrowser = isBrowserToolName(newest.toolName);
  const newestIsFile = isFileToolName(newest.toolName);
  for (let index = toolItems.length - 2; index >= 0; index -= 1) {
    if ((browserUrl || !newestIsBrowser) && (filePath || !newestIsFile)) break;
    const item = toolItems[index];
    if (!item) continue;
    const older = parseToolTelemetryItem(item.text);
    if (newestIsBrowser && !browserUrl && isBrowserToolName(older.toolName)) {
      browserUrl = older.url;
    }
    if (newestIsFile && !filePath && isFileToolName(older.toolName)) {
      filePath = older.filePath;
    }
  }
  return { toolName: newest.toolName, browserUrl, filePath };
};

const toCommentLine = (value: string): string => `  // ${value}`;

const derivePseudoEditor = (task: string): { fileName: string; language: string; lines: string[] } => {
  const normalized = task.trim().toLowerCase();
  if (normalized.includes("contact form")) {
    return {
      fileName: "ContactForm.tsx",
      language: "tsx",
      lines: [
        'export default function ContactForm() {',
        '  return (',
        '    <main className="mx-auto max-w-xl p-8">', 
        '      <h1 className="text-3xl font-semibold">Contact us</h1>',
        '      <form className="mt-6 space-y-4 rounded-2xl border p-6 shadow-sm">', 
        '        <input className="w-full rounded-lg border px-4 py-3" placeholder="Name" />',
        '        <input className="w-full rounded-lg border px-4 py-3" placeholder="Email" />',
        '        <textarea className="min-h-40 w-full rounded-lg border px-4 py-3" placeholder="Message" />',
        '        <button className="rounded-lg bg-black px-5 py-3 text-white">Send message</button>',
        '      </form>',
        '    </main>',
        '  );',
        '}',
      ],
    };
  }
  if (normalized.includes("hello world")) {
    return {
      fileName: "page.tsx",
      language: "tsx",
      lines: [
        'export default function Page() {',
        '  return (',
        '    <main className="flex min-h-screen items-center justify-center">', 
        '      <h1 className="text-5xl font-bold">Hello world</h1>',
        '    </main>',
        '  );',
        '}',
      ],
    };
  }
  if (normalized.includes("html")) {
    return {
      fileName: "index.html",
      language: "html",
      lines: [
        '<!DOCTYPE html>',
        '<html lang="en">',
        '<head>',
        '  <meta charset="UTF-8" />',
        '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
        '  <title>Working Draft</title>',
        '</head>',
        '<body>',
        `  <!-- ${task.trim()} -->`,
        '</body>',
        '</html>',
      ],
    };
  }
  return {
    fileName: "workbench.tsx",
    language: "tsx",
    lines: [
      'export function Workbench() {',
      toCommentLine(task.trim() || "Working on the requested task."),
      '  return (',
      '    <section>',
      '      <div>Implementing monitor preview...</div>',
      '    </section>',
      '  );',
      '}',
    ],
  };
};

const deriveEditorDocument = (params: {
  agent: AgentState;
  entries: OfficeDeskMonitorEntry[];
  fileNameOverride?: string | null;
}): OfficeDeskMonitor["editor"] => {
  const codeSource = [...params.entries]
    .reverse()
    .find((entry) => entry.kind === "assistant" || entry.kind === "tool" || entry.kind === "thinking");
  const sourceText = codeSource?.text ?? "";
  const codeFence = sourceText.match(CODE_FENCE_RE);
  let fileName =
    params.fileNameOverride ??
    extractPath(sourceText) ??
    extractPath(params.agent.lastUserMessage ?? "") ??
    null;
  let language = codeFence?.[1]?.trim() || "";
  let lines: string[] = [];

  if (codeFence?.[2]) {
    lines = codeFence[2].replace(/\r/g, "").split("\n");
  } else {
    const task =
      params.agent.lastUserMessage ??
      [...params.entries].reverse().find((entry) => entry.kind === "user")?.text ??
      "Working on the current request.";
    const pseudo = derivePseudoEditor(task);
    if (!fileName) fileName = pseudo.fileName;
    // A telemetry-supplied file keeps its own extension as the language
    // instead of inheriting the pseudo document's.
    if (!language && !params.fileNameOverride) language = pseudo.language;
    lines = pseudo.lines;
  }

  const resolvedFileName = fileName?.split("/").pop()?.trim() || "workbench.tsx";
  const resolvedLanguage =
    language ||
    resolvedFileName.split(".").pop()?.trim() ||
    "tsx";
  const terminalLines = params.entries
    .slice(-4)
    .map((entry) => `${entry.kind === "tool" ? "$ " : entry.kind === "user" ? "> " : ""}${entry.text}`);
  const cursorLine = Math.max(1, lines.length);
  const cursorColumn = Math.max(1, (lines[lines.length - 1]?.length ?? 0) + 1);

  return {
    fileName: resolvedFileName,
    language: resolvedLanguage,
    lines,
    terminalLines,
    cursorLine,
    cursorColumn,
  };
};

const summarizeMode = (params: {
  agent: AgentState;
  entries: OfficeDeskMonitorEntry[];
  browserUrl: string | null;
}): { mode: OfficeDeskMonitorMode; title: string; subtitle: string } => {
  const { agent, entries, browserUrl } = params;
  if (agent.status === "error") {
    return {
      mode: "error",
      title: "Run error",
      subtitle: agent.latestPreview ?? "The agent hit an error.",
    };
  }
  if (browserUrl) {
    let hostname = browserUrl;
    try {
      hostname = new URL(browserUrl).host || browserUrl;
    } catch {
      // Keep the raw URL when parsing fails.
    }
    return {
      mode: "browser",
      title: "Browsing",
      subtitle: hostname,
    };
  }
  if (agent.awaitingUserInput) {
    return {
      mode: "waiting",
      title: "Waiting",
      subtitle: agent.latestPreview ?? "Waiting for the next instruction.",
    };
  }
  if (
    agent.status === "running" ||
    agent.streamText ||
    agent.thinkingTrace ||
    entries.some((entry) => entry.live)
  ) {
    return {
      mode: "coding",
      title: "Working",
      subtitle: agent.latestPreview ?? "Live agent activity.",
    };
  }
  return {
    mode: "idle",
    title: "Idle",
    subtitle: agent.latestPreview ?? "No recent live activity.",
  };
};

// Mode derivation from real tool telemetry. Returns null when the telemetry
// does not pin a screen down (an unfamiliar tool on an inactive agent, an
// agent waiting on input) — the regex reconstruction then keeps its job.
const summarizeToolTelemetry = (params: {
  agent: AgentState;
  telemetry: DeskToolTelemetry;
  liveActivity: boolean;
}): {
  mode: OfficeDeskMonitorMode;
  title: string;
  subtitle: string;
  browserUrl: string | null;
  filePath: string | null;
} | null => {
  const { agent, telemetry, liveActivity } = params;
  if (isBrowserToolName(telemetry.toolName) && telemetry.browserUrl) {
    let hostname = telemetry.browserUrl;
    try {
      hostname = new URL(telemetry.browserUrl).host || telemetry.browserUrl;
    } catch {
      // Keep the raw URL when parsing fails.
    }
    return {
      mode: "browser",
      title: "Browsing",
      subtitle: hostname,
      browserUrl: telemetry.browserUrl,
      filePath: null,
    };
  }
  if (isFileToolName(telemetry.toolName) && telemetry.filePath) {
    return {
      mode: "coding",
      title: "Working",
      subtitle: telemetry.filePath,
      browserUrl: null,
      filePath: telemetry.filePath,
    };
  }
  if (agent.awaitingUserInput || !liveActivity) return null;
  return {
    mode: "coding",
    title: "Working",
    subtitle: `Running ${telemetry.toolName}`,
    browserUrl: null,
    filePath: null,
  };
};

export const buildOfficeDeskMonitor = (
  agent: AgentState,
): OfficeDeskMonitor => {
  const monitorOutputLines = agent.outputLines.slice(-MONITOR_HISTORY_LINE_LIMIT);
  const chatItems = buildAgentChatItems({
    outputLines: monitorOutputLines,
    streamText: agent.streamText,
    liveThinkingTrace: agent.thinkingTrace ?? "",
    showThinkingTraces: agent.showThinkingTraces,
    toolCallingEnabled: agent.toolCallingEnabled,
  });
  const flatEntries = chatItems
    .map(flattenMonitorEntry)
    .filter((entry): entry is OfficeDeskMonitorEntry => Boolean(entry));
  const latestEntries = flatEntries.slice(-6);
  const browserScanEntries = flatEntries.slice(-MONITOR_BROWSER_SCAN_ENTRY_LIMIT);
  const regexBrowserUrl =
    [
      agent.lastUserMessage ?? "",
      agent.latestPreview ?? "",
      ...latestEntries.map((entry) => entry.text),
      ...browserScanEntries.map((entry) => entry.text),
    ]
      .flatMap((text) => [
        ...extractUrls(text),
        ...extractDomains(text)
          .filter(() => BROWSER_KEYWORD_RE.test(text) || BROWSER_INTENT_RE.test(text)),
      ])
      .map((value) => normalizeBrowserUrl(value))
      .find((value): value is string => Boolean(value)) ??
    null;
  const liveActivity =
    agent.status === "running" ||
    Boolean(agent.streamText) ||
    Boolean(agent.thinkingTrace) ||
    latestEntries.some((entry) => entry.live);
  // Real tool events win over the regex reconstruction; a run error still
  // takes the screen regardless of what the last tool was doing.
  const telemetry = agent.status === "error" ? null : deriveToolTelemetry(chatItems);
  const telemetrySummary = telemetry
    ? summarizeToolTelemetry({ agent, telemetry, liveActivity })
    : null;
  const modeSummary =
    telemetrySummary ??
    summarizeMode({
      agent,
      entries: latestEntries,
      browserUrl: regexBrowserUrl,
    });
  const browserUrl = telemetrySummary
    ? telemetrySummary.browserUrl
    : regexBrowserUrl;
  return {
    agentId: agent.agentId,
    agentName: agent.name,
    mode: modeSummary.mode,
    source: telemetrySummary ? "tool-telemetry" : "reconstructed",
    title: modeSummary.title,
    subtitle: modeSummary.subtitle,
    browserUrl,
    updatedAt: agent.lastActivityAt ?? agent.lastAssistantMessageAt ?? null,
    live: liveActivity,
    entries: latestEntries,
    editor:
      modeSummary.mode === "coding"
        ? deriveEditorDocument({
            agent,
            entries: flatEntries,
            fileNameOverride: telemetrySummary?.filePath ?? null,
          })
        : null,
  };
};
