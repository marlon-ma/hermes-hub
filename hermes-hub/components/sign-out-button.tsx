"use client";

import { LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { clearPendingChatCommands } from "@/lib/hermes/pending-chat-command";

export function SignOutButton() {
  const router = useRouter();
  const [isPending, setIsPending] = useState(false);

  async function signOut() {
    setIsPending(true);
    const supabase = createClient();
    await supabase.auth.signOut();
    await clearPendingChatCommands();
    try {
      for (let index = window.localStorage.length - 1; index >= 0; index -= 1) {
        const key = window.localStorage.key(index);
        if (
          key?.startsWith("hermes-active-command:") ||
          key?.startsWith("hermes-chat-model:") ||
          key?.startsWith("hermes-draft:") ||
          key?.startsWith("hermes-draft-order") ||
          key?.startsWith("hermes-goal-mode:") ||
          key?.startsWith("hermes-seen-") ||
          key?.startsWith("hermes-speak:")
        ) {
          window.localStorage.removeItem(key);
        }
      }
    } catch {
      // Server-side auth is already cleared. Browser storage cleanup is a
      // privacy backstop and must not trap the person on the signed-in page.
    }
    router.replace("/login");
    router.refresh();
  }

  return (
    <button className="soft-button" disabled={isPending} onClick={signOut} type="button">
      <LogOut aria-hidden="true" size={15} />
      {isPending ? "Signing out…" : "Sign out"}
    </button>
  );
}
