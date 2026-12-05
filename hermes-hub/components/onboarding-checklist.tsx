"use client";

import {
  Brain,
  CircleAlert,
  LoaderCircle,
  PlugZap,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";

import type { OnboardingStatus } from "@/app/api/personal/onboarding/route";
import { Pill, StatusDot, Tile, TileList } from "@/components/ui";
import "../app/styles/onboarding-checklist.css";

const DISMISS_KEY = "hermes-onboarding-checklist-dismissed";

type Item = {
  done: boolean;
  href: string;
  icon: typeof PlugZap;
  label: string;
  hint: string;
};

function ChecklistItems({ status }: { status: OnboardingStatus }) {
  const items: Item[] = [
    {
      done: status.setupDone,
      href: "/my-saad",
      icon: Sparkles,
      label: "Saad created",
      hint: "Your private runtime and memory boundary.",
    },
    {
      done: status.toolsConnected,
      href: "/connections",
      icon: PlugZap,
      label: "Link tools",
      hint: "Gmail, Calendar, Drive — whatever Saad should reach.",
    },
    {
      done: status.memoryImported,
      href: "/memory",
      icon: Brain,
      label: "Import memory",
      hint: "Bring in what you have already told other assistants.",
    },
    {
      done: status.slackConnected,
      href: "/connections",
      icon: PlugZap,
      label: "Connect Slack",
      hint: "Talk to Saad from where your team already is.",
    },
  ];
  return (
    <TileList well className="onboarding-checklist-items">
      {items.map((item, index) => (
        <Tile
          key={item.label}
          href={item.href}
          index={index}
          size="sm"
          className="onboarding-checklist-item"
          data-done={item.done}
          leading={<StatusDot tone={item.done ? "positive" : "muted"} />}
          leadingTone="bare"
          title={item.label}
          description={item.done ? undefined : item.hint}
          trailing={item.done ? <Pill tone="positive">Done</Pill> : <span className="onboarding-checklist-go" aria-hidden="true">→</span>}
        />
      ))}
    </TileList>
  );
}

export function OnboardingChecklist() {
  const [status, setStatus] = useState<OnboardingStatus | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(() => {
      try {
        if (window.localStorage.getItem(DISMISS_KEY) === "1") setDismissed(true);
      } catch {
        // Storage unavailable — the checklist stays visible.
      }
    }, 0);
    fetch("/api/personal/onboarding", { headers: { accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { onboarding?: OnboardingStatus } | null) => {
        if (alive && data?.onboarding) setStatus(data.onboarding);
      })
      .catch(() => {
        // A failed poll just hides the checklist; onboarding is never a blocker.
      });
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, []);

  if (dismissed) return null;
  if (!status) {
    return (
      <div className="onboarding-checklist ui-panel" data-pad="sm" data-loading="true">
        <LoaderCircle aria-hidden="true" className="spin" size={15} />
      </div>
    );
  }
  const allDone = status.setupDone && status.toolsConnected && status.memoryImported && status.slackConnected;
  if (allDone) return null;
  const doneCount = [status.setupDone, status.toolsConnected, status.memoryImported, status.slackConnected].filter(Boolean).length;

  function dismiss() {
    setDismissed(true);
    try {
      window.localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // Best-effort.
    }
  }

  return (
    <section aria-label="Finish setting up your Saad" className="onboarding-checklist ui-panel" data-pad="sm">
      <div className="onboarding-checklist-head">
        <span className="onboarding-checklist-title">
          <Sparkles aria-hidden="true" size={14} />
          Finish setting up {status.displayName}
          <span className="ui-section-count">{doneCount}/4</span>
        </span>
        <button aria-label="Dismiss" className="onboarding-checklist-dismiss icon-button" onClick={dismiss} type="button">
          <X aria-hidden="true" size={14} />
        </button>
      </div>
      <ChecklistItems status={status} />
      {status.setupDone && !status.toolsConnected ? (
        <p className="onboarding-checklist-note">
          <CircleAlert aria-hidden="true" size={12} />
          Tools are linked after your private runtime is ready — that&apos;s the next step.
        </p>
      ) : null}
    </section>
  );
}
