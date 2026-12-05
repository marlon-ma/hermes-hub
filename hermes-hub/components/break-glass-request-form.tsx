"use client";

import { LoaderCircle, ShieldAlert, TimerReset } from "lucide-react";
import { useRouter } from "next/navigation";
import { FormEvent, useId, useState, useTransition } from "react";
import { FieldStack, Note, Panel, SectionHeader, SelectField, Stack, TextAreaField, TextField } from "@/components/ui";
import styles from "./manage-workspace.module.css";

const REASON_MIN = 20;
const REASON_MAX = 1000;

/**
 * A security admin files a break-glass request to enter another employee's
 * private workspace. Mounting is gated to security admins by the page; the API
 * re-checks authorization server-side regardless of what renders here.
 */
export function BreakGlassRequestForm() {
  const router = useRouter();
  const id = useId();
  const [subject, setSubject] = useState("");
  const [workspaceMode, setWorkspaceMode] = useState<"company" | "personal">("company");
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [done, setDone] = useState(false);
  const [isPending, startTransition] = useTransition();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    setDone(false);
    startTransition(async () => {
      const response = await fetch("/api/privacy-access-requests", {
        body: JSON.stringify({ subject, workspace_mode: workspaceMode, reason }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
      if (!response.ok) {
        setMessage(body?.error || "Emergency access request could not be filed.");
        return;
      }
      setSubject("");
      setReason("");
      setDone(true);
      router.refresh();
    });
  }

  const reasonInvalid = reason.trim().length > 0 && reason.trim().length < REASON_MIN;

  return (
    <Panel as="form" onSubmit={submit} aria-label="File emergency access request">
      <Stack gap="lg">
        <SectionHeader
          eyebrow="Security admin"
          title="Request emergency access"
          hint="Break-glass into another employee's private workspace. Every request is audited."
          style={{ margin: 0 }}
        />
        <div className={styles.setupForm}>
          <FieldStack label="Subject user id" htmlFor={`${id}-subject`}>
            <TextField
              autoComplete="off"
              id={`${id}-subject`}
              onChange={(event) => setSubject(event.target.value)}
              placeholder="00000000-0000-4000-8000-000000000000"
              required
              value={subject}
            />
          </FieldStack>
          <FieldStack label="Workspace" htmlFor={`${id}-workspace`}>
            <SelectField id={`${id}-workspace`} onChange={(event) => setWorkspaceMode(event.target.value as "company" | "personal")} value={workspaceMode}>
              <option value="company">Company workspace</option>
              <option value="personal">Personal workspace</option>
            </SelectField>
          </FieldStack>
          <FieldStack
            label="Reason"
            htmlFor={`${id}-reason`}
            help={<span aria-live="polite">{reason.trim().length}/{REASON_MAX}{reasonInvalid ? ` · at least ${REASON_MIN} characters` : ""}</span>}
          >
            <TextAreaField
              id={`${id}-reason`}
              invalid={reasonInvalid}
              maxLength={REASON_MAX}
              minLength={REASON_MIN}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Why this access is needed, what you expect to find, and the incident it relates to."
              required
              rows={4}
              value={reason}
            />
          </FieldStack>
        </div>
        <Note icon={<TimerReset aria-hidden="true" />}>
          Windows are capped at 1 hour. Approval does not auto-grant access — it is executed manually and audited.
        </Note>
        <div className={styles.setupActions}>
          <p aria-live="polite" role={message ? "alert" : undefined} style={message ? { color: "var(--attention)" } : undefined}>
            {message || (done ? "Request filed. The subject decides whether to grant access." : "")}
          </p>
          <button className="primary-button" disabled={isPending || reasonInvalid} type="submit">
            {isPending ? <LoaderCircle className="spin" size={15} /> : <ShieldAlert size={15} />} File request
          </button>
        </div>
      </Stack>
    </Panel>
  );
}
