"use client";

// Delight beats ("let Saad celebrate"): the mascot's `complete` state finally
// gets to render. Two small, reusable moments — no sounds, no badges, no
// streaks, no confetti library; the brand is calm competence. Motion is a
// single scale-in (styles/completeness.css `.celebration-pop`) that collapses
// to a plain fade under prefers-reduced-motion.
//
// Mount points (chat surfaces are wave-2; see .sweep/wiring/completeness.md):
//   * my-saad-setup.tsx — <CelebrationInterstitial> for 2s after provisioning
//     succeeds, before entering chat.
//   * chat-hub.tsx — <FirstReplyCard storageKey="hermes-first-reply" …> under
//     the first-ever completed reply in My Saad.
// The Takeout card in Settings already uses the mascot-complete beat directly.

import { useEffect, useState } from "react";
import { SaadMascot } from "@/components/saad-mascot";

/** Full-card moment: mascot `complete`, headline, sub — auto-advances after
 *  `durationMs` (skipped entirely for reduced-motion users, who get a plain
 *  render until the timer fires; the timer still fires so flows continue). */
export function CelebrationInterstitial({
  title,
  subtitle,
  durationMs = 2000,
  onDone,
}: {
  title: string;
  subtitle?: string;
  durationMs?: number;
  onDone?: () => void;
}) {
  useEffect(() => {
    if (!onDone) return;
    const timer = setTimeout(onDone, durationMs);
    return () => clearTimeout(timer);
  }, [durationMs, onDone]);

  return (
    <div className="panel celebration-card celebration-pop" role="status">
      <SaadMascot state="complete" size="compact" priority />
      <strong>{title}</strong>
      {subtitle ? <small>{subtitle}</small> : null}
    </div>
  );
}

/** One-time inline card keyed on localStorage: renders until dismissed, then
 *  never again on this browser. Starts hidden and reveals in an effect so the
 *  server render never disagrees with a returning visitor's client render. */
export function FirstReplyCard({
  storageKey,
  title,
  body,
}: {
  storageKey: string;
  title: string;
  body: string;
}) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    try {
      // One deliberate mount-time reveal after reading localStorage — an
      // external system the server render cannot see. The single extra render
      // is the point (SSR shows nothing; a first-timer's client shows the
      // card), so the cascading-render rule is suppressed knowingly.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (!window.localStorage.getItem(storageKey)) setVisible(true);
    } catch {
      // Storage unavailable (private mode): show nothing rather than nag forever.
    }
  }, [storageKey]);

  if (!visible) return null;

  function dismiss() {
    try {
      window.localStorage.setItem(storageKey, new Date().toISOString());
    } catch {
      // Best effort — dismissal still hides it for this session.
    }
    setVisible(false);
  }

  return (
    <div className="panel celebration-card celebration-pop" role="status">
      <SaadMascot state="complete" size="mini" />
      <strong>{title}</strong>
      <small>{body}</small>
      <button className="ghost-button" onClick={dismiss} type="button">
        Got it
      </button>
    </div>
  );
}
