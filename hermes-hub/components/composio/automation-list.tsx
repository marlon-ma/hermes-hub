"use client";

import { LoaderCircle, LockKeyhole, Trash2, Zap } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { formatTimestamp, ShimmerTile, ToolkitLogo } from "@/components/composio/permission-badge";
import type {
  ComposioTrigger,
  ComposioTriggerRecipe,
  FetchPhase,
} from "@/components/composio/workspace";
import { EmptyState, Note, Pill, Tile, TileList } from "@/components/ui";

// Automations tab: every trigger the user has turned on, with the recipe
// name, the exact account it acts for, the data fields it delivers, an
// enable switch (PATCH) and delete (DELETE). Automations are off by default
// — new ones are turned on from an app's detail drawer, so the empty state
// points at Discover.

export function ComposioAutomationList({
  onExplore,
  personalRuntimeReady,
}: {
  onExplore: () => void;
  personalRuntimeReady: boolean;
}) {
  const [recipes, setRecipes] = useState<ComposioTriggerRecipe[]>([]);
  const [triggers, setTriggers] = useState<ComposioTrigger[]>([]);
  const [phase, setPhase] = useState<FetchPhase>("loading");
  const [pendingId, setPendingId] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/api/personal/composio/triggers", { cache: "no-store", signal });
      if (!response.ok) throw new Error("triggers_unavailable");
      const payload = await response.json() as {
        recipes?: ComposioTriggerRecipe[];
        triggers?: ComposioTrigger[];
      };
      setRecipes(Array.isArray(payload.recipes) ? payload.recipes : []);
      setTriggers(Array.isArray(payload.triggers) ? payload.triggers : []);
      setPhase("ready");
    } catch (loadError) {
      if (loadError instanceof DOMException && loadError.name === "AbortError") return;
      setPhase((current) => (current === "ready" ? current : "error"));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // Deferred a tick — the house idiom — so first paint never blocks on fetch.
    const timer = window.setTimeout(() => {
      void load(controller.signal);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  function recipeFor(trigger: ComposioTrigger): ComposioTriggerRecipe | null {
    return recipes.find((recipe) => recipe.key === trigger.recipeKey) ?? null;
  }

  async function setEnabled(trigger: ComposioTrigger, enabled: boolean) {
    setPendingId(trigger.id);
    try {
      const response = await fetch(`/api/personal/composio/triggers/${trigger.id}`, {
        body: JSON.stringify({ enabled }),
        headers: { "Content-Type": "application/json" },
        method: "PATCH",
      });
      if (!response.ok) throw new Error("Automation update failed.");
      setTriggers((current) => current.map((row) =>
        row.id === trigger.id ? { ...row, enabled } : row,
      ));
    } catch (actionError) {
      toast.error(actionError instanceof Error ? actionError.message : "Automation update failed.");
    } finally {
      setPendingId(null);
    }
  }

  async function remove(trigger: ComposioTrigger) {
    const name = recipeFor(trigger)?.name ?? trigger.recipeKey;
    if (typeof window !== "undefined" && !window.confirm(`Delete the "${name}" automation? Saad stops receiving these events.`)) return;
    setPendingId(trigger.id);
    try {
      const response = await fetch(`/api/personal/composio/triggers/${trigger.id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 204) throw new Error("The automation could not be deleted.");
      setTriggers((current) => current.filter((row) => row.id !== trigger.id));
      toast.success("Automation deleted.");
    } catch (actionError) {
      toast.error(actionError instanceof Error ? actionError.message : "The automation could not be deleted.");
    } finally {
      setPendingId(null);
    }
  }

  if (phase === "loading") {
    return (
      <TileList className="connector-accounts" well>
        <ShimmerTile />
      </TileList>
    );
  }

  if (phase === "error") {
    return (
      <Note icon={<LockKeyhole aria-hidden="true" size={16} />} tone="attention">
        <strong>Automations could not be loaded</strong>
        <span className="connector-note-copy">
          Existing automations keep running.{" "}
          <button className="text-button" onClick={() => void load()} type="button">Try again</button>
        </span>
      </Note>
    );
  }

  if (triggers.length === 0) {
    return (
      <EmptyState
        actions={<button className="secondary-button" onClick={onExplore} type="button">Discover apps</button>}
        className="connector-empty"
        description="Turn on a reviewed recipe from an app's page — for example a new important email or a newly assigned issue. Each automation acts for exactly one of your accounts."
        icon={<Zap aria-hidden="true" size={20} />}
        title="Automations are off by default"
      />
    );
  }

  return (
    <TileList className="connector-accounts" well>
      {triggers.map((trigger, index) => {
        const recipe = recipeFor(trigger);
        const name = recipe?.name ?? trigger.recipeKey;
        const lastEvent = formatTimestamp(trigger.lastEventAt);
        const rowPending = pendingId === trigger.id;
        return (
          <Tile
            align="start"
            className="connector-account-row"
            data-pending={rowPending ? "true" : undefined}
            description={`${trigger.enabled ? "On" : "Off"}${lastEvent ? ` · Last event ${lastEvent}` : " · No events yet"}`}
            index={Math.min(index, 14)}
            key={trigger.id}
            leading={<span className="connector-logo"><ToolkitLogo size={16} slug={trigger.toolkit} /></span>}
            leadingTone="bare"
            meta={(
              <span className="connector-recipe-fields">
                Delivers: {recipe && recipe.fields.length > 0 ? recipe.fields.join(" · ") : "no data fields"}
              </span>
            )}
            static
            title={<>
              <span className="connector-account-hint" title={name}>{name}</span>
              {trigger.accountLabel ? <Pill tone="accent">{trigger.accountLabel}</Pill> : null}
            </>}
            trailing={rowPending ? (
              <LoaderCircle aria-hidden="true" className="spin" size={16} />
            ) : (
              <div className="connector-account-actions">
                <button
                  aria-checked={trigger.enabled}
                  aria-label={`${name} automation`}
                  className="connector-switch"
                  disabled={pendingId !== null || !personalRuntimeReady}
                  onClick={() => void setEnabled(trigger, !trigger.enabled)}
                  role="switch"
                  type="button"
                />
                <button
                  aria-label={`Delete ${name} automation`}
                  className="icon-button"
                  disabled={pendingId !== null || !personalRuntimeReady}
                  onClick={() => void remove(trigger)}
                  type="button"
                >
                  <Trash2 aria-hidden="true" size={15} />
                </button>
              </div>
            )}
          />
        );
      })}
    </TileList>
  );
}
