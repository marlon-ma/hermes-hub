import type { ActionApproval } from "./approvals.ts";

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() && value !== "[redacted]" ? value : null;
}
function addresses(value: unknown): string[] {
  if (typeof value === "string" && value.startsWith("[")) {
    try { return addresses(JSON.parse(value)); } catch { return []; }
  }
  return (Array.isArray(value) ? value : [value]).flatMap((item) => text(item) ? [text(item)!] : []);
}

/** Only fields from the authenticated immutable proposal summary. Never fill
 * missing content from an assistant's prose or expose internal account ids. */
export function emailApprovalPreview(approval: ActionApproval) {
  const summary = approval.payload_summary;
  const reply = approval.action === "gmail.thread.reply" || (summary.toolkit === "gmail" && summary.tool === "GMAIL_REPLY_TO_THREAD");
  const send = ["gmail.send", "gmail.email.send"].includes(approval.action) || (summary.toolkit === "gmail" && summary.tool === "GMAIL_SEND_EMAIL");
  if (!reply && !send) return null;
  const args = summary.arguments && typeof summary.arguments === "object" && !Array.isArray(summary.arguments) ? summary.arguments as Record<string, unknown> : summary;
  const to = addresses(args.recipient_email ?? args.to);
  const extra = addresses(args.extra_recipients);
  const body = text(args.message_body ?? args.body ?? args.body_preview);
  return {
    title: reply ? (to.length ? `Reply to ${to.join(", ")}` : "Reply to an email thread") : "Send an email",
    confirmLabel: reply ? "Send reply" : "Send email",
    from: text(summary.account_label),
    to: [...to, ...extra], cc: addresses(args.cc), bcc: addresses(args.bcc),
    subject: text(args.subject ?? summary.subject), body,
    incomplete: !body || summary.preview_truncated === true || body.endsWith("…") || "body_preview" in args,
    html: args.is_html === true || args.is_html === "true",
  };
}
