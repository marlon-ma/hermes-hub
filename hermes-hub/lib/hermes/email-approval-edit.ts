export type EmailApprovalEdit = { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string };

export function parseEmailApprovalEdit(value: unknown): EmailApprovalEdit | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== "bcc,body,cc,subject,to") return null;
  for (const key of ["to", "cc", "bcc"]) {
    const list = row[key];
    if (!Array.isArray(list) || list.length > 50 || (key === "to" && !list.length) || !list.every(address => typeof address === "string" && address.length <= 254 && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(address))) return null;
  }
  if (typeof row.subject !== "string" || row.subject.length > 998 || /[\r\n\0]/.test(row.subject)) return null;
  if (typeof row.body !== "string" || !row.body.trim() || row.body.length > 16_000 || row.body.includes("\0")) return null;
  return { to: [...row.to as string[]], cc: [...row.cc as string[]], bcc: [...row.bcc as string[]], subject: row.subject, body: row.body };
}

export function editableEmailApproval(summary: Record<string, unknown>): boolean {
  return summary.toolkit === "gmail" && ["GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD"].includes(String(summary.tool));
}
