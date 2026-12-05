"use client";

import { Blocks, LoaderCircle, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { A2uiSurface, MarkdownContext, basicCatalog } from "@a2ui/react/v0_9";
import { MessageProcessor } from "@a2ui/web_core/v0_9";
import { renderMarkdown } from "@a2ui/markdown-it";
import type { A2UiPart } from "@/lib/hermes/chat-ui-parts";
import { validateA2UiSurface } from "@/lib/hermes/a2ui-surface";
import type { ChatUiIntent } from "@/lib/hermes/chat-ui-intent";
import { Panel } from "@/components/ui";

type IntentHandler = (input: ChatUiIntent) => void;

function createProcessor(part: A2UiPart, intent: () => IntentHandler | undefined) {
  return new MessageProcessor([basicCatalog], (action) => {
    intent()?.({
      action: action.name,
      label: action.name.replace(/[._:-]+/g, " "),
      payload: action.context,
      source: "a2ui",
      sourceComponentId: action.sourceComponentId,
      surfaceId: action.surfaceId,
    });
  }, { version: "v0.9" });
}

type Processor = ReturnType<typeof createProcessor>;
type SurfaceState =
  | { status: "processing" }
  | { part: A2UiPart; processor: Processor; status: "ready" }
  | { error: string; status: "failed" };

/** The processor is the external system here: it owns the surface's data
 *  model (form values the person typed), so it is built once per part and
 *  published through a tiny store rather than re-created on every composer
 *  render. Actions read the latest intent callback at click time. */
function createSurfaceStore() {
  let state: SurfaceState = { status: "processing" };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => state,
    set(next: SurfaceState) {
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const PROCESSING: SurfaceState = { status: "processing" };

export function A2UiChatSurface({
  onIntent,
  part,
}: {
  onIntent?: IntentHandler;
  part: A2UiPart;
}) {
  const intentRef = useRef(onIntent);
  useEffect(() => { intentRef.current = onIntent; }, [onIntent]);

  const [store] = useState(createSurfaceStore);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, () => PROCESSING);

  useEffect(() => {
    const validated = validateA2UiSurface(part);
    if (!validated.ok) {
      store.set({ error: validated.error, status: "failed" });
      return;
    }
    try {
      const processor = createProcessor(part, () => intentRef.current);
      processor.processMessages(validated.messages);
      store.set(processor.model.getSurface(part.surfaceId)
        ? { part, processor, status: "ready" }
        : { error: "The A2UI surface was not created.", status: "failed" });
    } catch {
      store.set({ error: "The A2UI renderer could not process this surface.", status: "failed" });
    }
  }, [part, store]);

  if (state.status === "failed") {
    return (
      <div className="chat-ui-diagnostic" role="status">
        <TriangleAlert aria-hidden="true" size={15} />
        <span>{state.error}</span>
      </div>
    );
  }

  const surface = state.status === "ready" && state.part === part
    ? state.processor.model.getSurface(part.surfaceId)
    : undefined;

  return (
    <Panel as="section" className="chat-ui-surface a2ui-chat-surface" data-phase={part.phase} pad="none">
      <div className="chat-ui-surface-label ui-band">
        <Blocks aria-hidden="true" size={14} />
        <span>{part.title || "Interactive result"}</span>
      </div>
      <div className="a2ui-chat-canvas">
        {surface ? (
          <MarkdownContext.Provider value={renderMarkdown}>
            <A2uiSurface surface={surface} />
          </MarkdownContext.Provider>
        ) : (
          <div className="chat-ui-diagnostic" role="status">
            <LoaderCircle aria-hidden="true" className="spin" size={15} /> Preparing interactive result…
          </div>
        )}
      </div>
    </Panel>
  );
}
