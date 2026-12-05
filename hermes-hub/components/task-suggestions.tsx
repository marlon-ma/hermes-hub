"use client";

import { Check, Lightbulb, Loader2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Panel, SectionHeader, Tile, TileList } from "@/components/ui";
import { useAdaptivePoll } from "@/components/use-adaptive-poll";

export type TaskSuggestion = {
  id: string;
  runtimeId: string;
  title: string;
  body: string | null;
  assignee: string | null;
  sourceConversationId: string | null;
  reason: string | null;
  createdAt: string;
};

/**
 * What Saad thinks is worth doing, waiting on you.
 *
 * Suggestions are proposals, not cards: nothing reaches the board until you
 * accept, and accepting files the task under your name with the agent recorded
 * as the suggester. Dismissing is one tap and final for that suggestion.
 *
 * The strip hides itself entirely when there is nothing pending, so the board
 * looks exactly as it does today until an agent actually proposes something.
 */
export function TaskSuggestions({ onAccepted }: { onAccepted?: () => void }) {
  const [suggestions, setSuggestions] = useState<TaskSuggestion[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/tasks/suggestions", { headers: { accept: "application/json" } });
      if (!response.ok) return;
      const data = (await response.json()) as { suggestions?: TaskSuggestion[] };
      setSuggestions(data.suggestions ?? []);
    } catch {
      // A dropped poll is not worth surfacing; the next visit reloads.
    }
  }, []);

  useEffect(() => {
    // Kick the first read onto a task so the effect body stays a pure
    // subscription (no synchronous setState cascade).
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  // Steady 60s, paused while the tab is hidden and refreshed on return.
  useAdaptivePoll(() => void load(), { activeMs: 60_000, idleMs: 60_000, active: false });

  async function decide(id: string, action: "accept" | "dismiss") {
    if (busyId) return;
    setBusyId(id);
    setError(null);
    try {
      const response = await fetch(`/api/tasks/suggestions/${id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? "That didn't go through. Try again.");
        return;
      }
      setSuggestions((current) => current.filter((entry) => entry.id !== id));
      if (action === "accept") onAccepted?.();
    } catch {
      setError("That didn't go through. Try again.");
    } finally {
      setBusyId(null);
    }
  }

  if (suggestions.length === 0) return null;

  return (
    <Panel as="section" tone="soft" pad="md" className="task-suggestions" aria-label="Suggested tasks">
      <SectionHeader
        className="task-suggestions-header"
        title={<><Lightbulb size={15} aria-hidden="true" /> Saad suggests</>}
        count={suggestions.length}
        hint="waiting on you · nothing runs until you accept"
      />
      {error ? <p className="inline-error" role="alert">{error}</p> : null}
      <TileList as="ul" className="task-suggestion-list" gap="lg">
        {suggestions.map((suggestion, index) => (
          <li key={suggestion.id}>
            <Tile
              static
              raised
              align="start"
              index={Math.min(index, 8)}
              className="task-suggestion"
              title={suggestion.title}
              description={suggestion.reason || suggestion.body ? (
                <>
                  {suggestion.reason ? <span>{suggestion.reason}</span> : null}
                  {suggestion.body ? <span className="task-suggestion-body">{suggestion.body}</span> : null}
                </>
              ) : undefined}
              meta={suggestion.assignee ? <span>For {suggestion.assignee}</span> : undefined}
              trailing={(
                <span className="task-suggestion-actions">
                  <button
                    className="soft-button"
                    disabled={busyId !== null}
                    onClick={() => decide(suggestion.id, "dismiss")}
                    type="button"
                  >
                    <X size={14} /> Not now
                  </button>
                  <button
                    className="primary-button"
                    disabled={busyId !== null}
                    onClick={() => decide(suggestion.id, "accept")}
                    type="button"
                  >
                    {busyId === suggestion.id ? <Loader2 className="spin" size={14} /> : <Check size={14} />}
                    Add to board
                  </button>
                </span>
              )}
            />
          </li>
        ))}
      </TileList>
    </Panel>
  );
}
