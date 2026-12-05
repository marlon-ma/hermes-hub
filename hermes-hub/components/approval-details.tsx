import { emailApprovalPreview } from "@/lib/hermes/approval-presentation";
import styles from "./inline-approval-card.module.css";
import { Clock3 } from "lucide-react";
import { KeyValueList, Pill } from "@/components/ui";
import type { ActionApproval } from "@/lib/hermes/approvals";

export function approvalTitle(approval: ActionApproval) {
  const email = emailApprovalPreview(approval);
  if (email) return email.title;
  if (approval.action === "calendar.create") return "Create a calendar event";
  if (approval.action === "calendar.update") return "Update a calendar event";
  if (approval.action === "browser.session.start") return `Allow browser action on ${String(approval.payload_summary.domain ?? "this site")}`;
  if (isComposioApproval(approval)) return `${asText(approval.payload_summary.toolkit) || "Connected app"} action`;
  return approval.action.split(/[._:]+/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

/** Composio proposals are recognized by shape: the gateway's summary always
 * carries toolkit + tool (see build_composio_summary in the tool gateway),
 * which covers catalog actions like `github.issue_comment.create` as well as
 * the generic `composio.*` fallback for tools the catalog does not name. */
function isComposioApproval(approval: ActionApproval) {
  const summary = approval.payload_summary;
  return (
    (typeof summary.toolkit === "string" && typeof summary.tool === "string") ||
    approval.action.startsWith("composio.")
  );
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Scope pills shared by every action: one-shot authorization and its expiry. */
function ScopePills({ approval, children }: { approval: ActionApproval; children?: React.ReactNode }) {
  return (
    <div className="approval-meta-row">
      <Pill>Single use</Pill>
      <Pill>
        <Clock3 aria-hidden="true" />
        Expires {new Date(approval.expires_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      </Pill>
      {children}
    </div>
  );
}

/** Action-aware preview of the immutable payload bound to this approval. */
export function ApprovalBody({ approval }: { approval: ActionApproval }) {
  const summary = approval.payload_summary;
  const email = emailApprovalPreview(approval);
  if (email) {
    return <>
      <dl className={styles.emailFields}>
        {email.from ? <><dt>From</dt><dd>{email.from}</dd></> : null}
        <dt>To</dt><dd>{email.to.length ? email.to.join(", ") : "Recipients are not included in this preview"}</dd>
        {email.cc.length ? <><dt>Cc</dt><dd>{email.cc.join(", ")}</dd></> : null}
        {email.bcc.length ? <><dt>Bcc</dt><dd>{email.bcc.join(", ")}</dd></> : null}
        {email.subject ? <><dt>Subject</dt><dd>{email.subject}</dd></> : null}
      </dl>
      {email.body ? <div className={styles.emailBody}>{email.body}</div> : null}
      {email.incomplete ? <p className={styles.previewNotice}>
        {email.body ? "This is a shortened preview, not the complete message." : "The message body was withheld from this approval preview. Review the original draft before approving."}
      </p> : null}
      {email.html ? <p className={styles.previewNotice}>HTML source shown as text for review.</p> : null}
      <ScopePills approval={approval} />
    </>;
  }
  if (approval.action === "calendar.create") {
    const title = asText(summary.title);
    const start = asText(summary.start);
    const end = asText(summary.end);
    const attendees = asCount(summary.attendees_count);
    return (
      <>
        <KeyValueList
          className="approval-detail"
          items={[
            { key: "Title", value: title || "(untitled)" },
            { key: "When", value: [start, end].filter(Boolean).join(" → ") || "—" },
            ...(attendees > 0 ? [{ key: "Attendees", value: attendees }] : []),
          ]}
        />
        <ScopePills approval={approval} />
      </>
    );
  }
  if (approval.action === "calendar.update") {
    const eventId = asText(summary.event_id);
    const title = asText(summary.title);
    const start = asText(summary.start);
    const end = asText(summary.end);
    return (
      <>
        <KeyValueList
          className="approval-detail"
          items={[
            { key: "Event", value: title || eventId || "(unnamed event)" },
            { key: "When", value: [start, end].filter(Boolean).join(" → ") || "—" },
          ]}
        />
        <ScopePills approval={approval} />
      </>
    );
  }
  if (isComposioApproval(approval)) {
    // Argument values are already redacted/truncated server-side
    // (build_composio_summary in the tool gateway) — render, never interpret.
    const toolkit = asText(summary.toolkit);
    const tool = asText(summary.tool);
    const account = asText(summary.account_label);
    const argEntries = Object.entries(asRecord(summary.arguments));
    return (
      <>
        <KeyValueList
          className="approval-detail"
          items={[
            { key: "App", value: toolkit || "—" },
            { key: "Action", value: tool || approval.action },
            ...(account ? [{ key: "Account", value: account }] : []),
          ]}
        />
        {argEntries.length ? (
          <details className="approval-preview">
            <summary>Show details</summary>
            <KeyValueList
              className="approval-detail"
              items={argEntries.map(([name, value]) => ({
                key: name,
                value: typeof value === "string" ? value : JSON.stringify(value),
              }))}
            />
          </details>
        ) : null}
        {summary.preview_truncated === true ? (
          <p className="approval-truncated">
            Preview shortened.{asCount(summary.omitted_argument_count) > 0 ? ` ${asCount(summary.omitted_argument_count)} additional fields are not shown.` : " Some values are abbreviated."}
          </p>
        ) : null}
        <ScopePills approval={approval} />
      </>
    );
  }
  // Generic fallback (browser.session.start, future actions).
  return (
    <>
      <p className="approval-summary">{String(summary.action ?? summary.reason ?? "A scoped action requested by your agent.")}</p>
      <div className="approval-meta-row">
        <Pill tone="accent">Level {String(summary.action_level ?? "protected")}</Pill>
        <Pill>
          <Clock3 aria-hidden="true" />
          Expires {new Date(approval.expires_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </Pill>
      </div>
    </>
  );
}
