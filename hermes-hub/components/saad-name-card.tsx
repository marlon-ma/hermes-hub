"use client";

import { CircleUserRound, LoaderCircle, PenLine } from "lucide-react";
import { FormEvent, useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";

import { FieldStack, Note, Panel, SectionHeader, Stack, TextField } from "@/components/ui";
import "../app/styles/saad-onboarding.css";

export function SaadNameCard({
  currentName,
  onSaved,
}: {
  currentName: string;
  onSaved?: (name: string) => void;
}) {
  const [name, setName] = useState(currentName);
  const [savedName, setSavedName] = useState(currentName);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const inputId = useId();

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error("Choose a name.");
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
      const response = await fetch("/api/personal/name", {
        body: JSON.stringify({ name: trimmed }),
        headers: { "Content-Type": "application/json" },
        method: "PATCH",
      });
      const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
      if (!response.ok) {
        throw new Error(body?.error ?? "The name could not be saved.");
      }
      toast.success("Name saved — it updates everywhere, including Slack.");
      setSavedName(trimmed);
      onSaved?.(trimmed);
      router.refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The name could not be saved. Check your connection and try again.");
      }
    });
  }

  return (
    <Panel as="article" className="saad-name-card">
      <Stack>
        <SectionHeader title="Saad’s name" actions={<CircleUserRound aria-hidden="true" className="faint" size={17} />} style={{ margin: 0 }} />
        <p className="saad-name-card-sub">
          What your agent is called in the sidebar, on its home, and in Slack messages.
        </p>
        <form className="saad-name-card-form" onSubmit={save}>
          <FieldStack label="Name" htmlFor={inputId}>
            <TextField
              id={inputId}
              disabled={isPending}
              maxLength={40}
              onChange={(event) => setName(event.target.value)}
              value={name}
            />
          </FieldStack>
          <button className="soft-button saad-name-card-save" disabled={isPending || !name.trim() || name.trim() === savedName} type="submit">
            {isPending ? <LoaderCircle aria-hidden="true" className="spin" size={14} /> : <PenLine aria-hidden="true" size={14} />}
            {isPending ? "Saving…" : "Save name"}
          </button>
        </form>
        {error ? <Note tone="attention" role="alert">{error}</Note> : null}
      </Stack>
    </Panel>
  );
}
