"use client";

import { useEffect, useState } from "react";
import { Note } from "@/components/ui";

// The auth callback redirects here with ?error=… on every failed sign-in, and
// the login page never read it — a rejected employee looped back to the same
// "Saad is waiting" screen, indistinguishable from a broken button. This reads
// the param once, shows the matching copy, and strips it so a refresh doesn't
// re-raise a stale error.
const MESSAGES: Record<string, string> = {
  not_invited:
    "This workspace is invite-only for Stack employees. Your email isn't on the list yet — ask your admin to add you, then try again.",
  brain_not_ready:
    "Sign-in is temporarily unavailable while the company workspace finishes starting up. This isn't about your access — wait a moment and try again, or ping your admin if it persists.",
  auth_confirmation:
    "That sign-in link didn't verify. It may have expired or already been used — request a fresh one and try again.",
  auth_callback:
    "That sign-in didn't complete. If this is your first time, your Stack email may not be invited yet — ask your admin, then try again.",
};

export function LoginErrorNotice() {
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("error");
    if (!code) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMessage(MESSAGES[code] ?? MESSAGES.auth_callback);
    url.searchParams.delete("error");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);

  if (!message) return null;
  return (
    <Note tone="attention" className="login-form-error login-callback-error" role="alert">
      {message}{" "}
      <a href="mailto:admin@example.com">Request access</a>
    </Note>
  );
}
