"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";

/** Retry server-rendered data without losing the current page's client drafts. */
export function PageRefreshButton() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return <button className="secondary-button" disabled={pending} onClick={() => startTransition(() => router.refresh())} type="button">
    {pending ? "Retrying…" : "Retry"}
  </button>;
}
