"use client";

import { useEffect, useRef, useState } from "react";
import { RuntimeSseDecoder } from "@/lib/hermes/runtime-sse";

export type BoardStreamState = "connecting" | "live" | "off";

/**
 * Subscribes to /api/tasks/stream and calls `onChange` whenever the worker
 * reports a board change. Reconnects with backoff; reports whether the
 * stream is live so the caller can slow its fallback poll down. Paused
 * while the tab is hidden, like the poll.
 */
export function useBoardStream(enabled: boolean, onChange: () => void, board = "default"): BoardStreamState {
  const [state, setState] = useState<BoardStreamState>("connecting");
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let controller: AbortController | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let backoff = 2000;

    const connect = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      controller = new AbortController();
      setState("connecting");
      try {
        const response = await fetch(board === "default" ? "/api/tasks/stream" : `/api/tasks/stream?board=${encodeURIComponent(board)}`, {
          headers: { accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
        const reader = response.body.getReader();
        const decoder = new RuntimeSseDecoder<{ board?: string; runtimeId?: string; version?: number }>();
        let sawHello = false;
        let ended = false;
        while (!cancelled && !ended) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const event of decoder.push(value)) {
            if ((event.payload.board ?? "default") !== board) continue;
            if (event.eventName === "hello") { sawHello = true; backoff = 2000; setState("live"); onChangeRef.current(); }
            else if (event.eventName === "change") onChangeRef.current();
            else if (event.eventName === "unreachable") setState("connecting");
            else if (event.eventName === "end") ended = true;
          }
        }
        if (!sawHello) throw new Error("stream ended before hello");
        setState("connecting");
        // A new hello refreshes the board, including changes while disconnected.
        backoff = 1000;
      } catch {
        if (cancelled) return;
        setState("off");
        backoff = Math.min(backoff * 2, 60_000);
      }
      if (!cancelled) retry = setTimeout(() => void connect(), backoff);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (!controller || controller.signal.aborted) void connect();
      } else {
        controller?.abort();
        controller = null;
        clearTimeout(retry);
        setState("off");
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void connect();
    return () => {
      cancelled = true;
      controller?.abort();
      clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, board]);

  return enabled ? state : "off";
}
