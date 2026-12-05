/**
 * Client-side conversation export.
 *
 * The Hub stores no messages by design — the runtime's transcript is the only
 * copy. Export therefore reads the transcript the Hub already fetched over the
 * authed conversation endpoint and turns it into a Markdown file entirely in
 * the browser: nothing new crosses the trust boundary, and nothing is shared.
 */

export type ExportableMessage = {
  content: string;
  role: "assistant" | "user";
};

export type ConversationExportInput = {
  /** e.g. "Saad" or an agent's name — labels assistant turns. */
  assistantLabel: string;
  exportedAt: Date;
  messages: ExportableMessage[];
  title: string;
  /** "Private" | "Company" — recorded in the header for provenance. */
  workspaceLabel: string;
};

/** Filesystem-safe slug from a conversation title: "Fix the corridor pricing
 *  doc?" → "fix-the-corridor-pricing-doc". Falls back to "conversation". */
export function exportFileSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug || "conversation";
}

function formatDateStamp(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function exportFileName(title: string, exportedAt: Date): string {
  return `${exportFileSlug(title)}-${formatDateStamp(exportedAt)}.md`;
}

/**
 * Renders the transcript as readable Markdown. Assistant turns are already
 * Markdown and pass through untouched (including any redacted-secret
 * placeholders the runtime produced); user turns are quoted verbatim.
 */
export function conversationToMarkdown(input: ConversationExportInput): string {
  const lines: string[] = [
    `# ${input.title.trim() || "Conversation"}`,
    "",
    `> Exported from Hermes Hub (${input.workspaceLabel} workspace) on ${formatDateStamp(input.exportedAt)}.`,
    "",
  ];
  for (const message of input.messages) {
    lines.push(`## ${message.role === "assistant" ? input.assistantLabel : "You"}`);
    lines.push("");
    lines.push(message.content.trim());
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Triggers a browser download of `text` as `filename`. Browser-only. */
export function downloadTextFile(filename: string, text: string, mimeType = "text/markdown"): void {
  const blob = new Blob([text], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
