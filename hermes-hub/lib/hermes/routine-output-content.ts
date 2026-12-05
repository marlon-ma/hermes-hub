/** Read the pinned scheduler's markdown envelope; never present its prompt as a report. */
export function routineOutputContent(raw: string, truncated = false): { kind: "response" | "silent" | "record" | "failed"; body: string; record: string | null } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const envelope = normalized.startsWith("# Cron Job:") && normalized.includes("**Job ID:**");
  if (envelope && /^# Cron Job:.*\(FAILED\)$/.test(normalized.split("\n")[0].trim())) return { kind: "failed", body: "", record: raw };
  const wrapped = envelope && normalized.includes("\n## Prompt\n");
  if (!wrapped) return { kind: "record", body: raw, record: null };
  if (truncated) return { kind: "record", body: "", record: raw };
  // Prompts can contain an example Response heading. The scheduler appends its
  // real response as the final envelope section; retain the full record below.
  const marker = "\n## Response\n\n";
  const index = normalized.lastIndexOf(marker);
  if (index < 0 || normalized.indexOf(marker) !== index) return { kind: "record", body: "", record: raw };
  const body = normalized.slice(index + marker.length).trim();
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  const silent = (line: string | undefined) => Boolean(line && /^(?:\[SILENT\]|SILENT|NO_REPLY|NO REPLY)$/i.test(line));
  if (silent(lines[0]) || silent(lines.at(-1))) return { kind: "silent", body: "", record: raw };
  if (!body || body === "(No response generated)") return { kind: "record", body: "", record: raw };
  return { kind: "response", body, record: raw };
}
