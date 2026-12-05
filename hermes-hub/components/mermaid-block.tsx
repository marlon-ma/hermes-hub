"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Renders a ```mermaid fenced block into an SVG, client-side.
 *
 * mermaid is heavy (~1.5 MB), so it is loaded lazily only when an
 * architecture page actually contains a diagram — the main bundle never sees
 * it. The theme follows the hub's light/dark toggle (documentElement dataset)
 * and re-renders when it flips.
 */
export function MermaidBlock({ code }: { code: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let observer: MutationObserver | null = null;

    const render = async () => {
      try {
        const mod = await import("mermaid");
        const mermaid = mod.default;
        const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "default";
        mermaid.initialize({ startOnLoad: false, theme, securityLevel: "strict" });
        const id = `mermaid-${Math.random().toString(36).slice(2, 10)}`;
        const { svg } = await mermaid.render(id, code);
        if (!cancelled && containerRef.current) {
          containerRef.current.innerHTML = svg;
          svgRef.current = svg;
          setError(null);
          setRendered(true);
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
    };

    void render();

    // Re-render on theme change so the diagram palette follows the UI.
    observer = new MutationObserver(() => void render());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [code]);

  const openFullSize = useCallback(() => {
    const svg = svgRef.current;
    if (!svg) return;
    // Mermaid renders HTML labels (<p>, <br>) inside the SVG, so serving it as
    // image/svg+xml makes the browser's XML parser reject it. Wrap it in an
    // HTML document instead: HTML parsing tolerates those tags, and the tab
    // keeps browser zoom (Cmd/Ctrl + scroll).
    const dark = document.documentElement.dataset.theme === "dark";
    const background = dark ? "#0d1117" : "#ffffff";
    const foreground = dark ? "#e6edf3" : "#1f2328";
    const html = [
      "<!DOCTYPE html>",
      "<html lang=\"en\">",
      "<head><meta charset=\"utf-8\"><title>Diagram</title>",
      `<style>html,body{margin:0;padding:24px;background:${background};color:${foreground}}`,
      "body{display:flex;justify-content:center;min-height:100vh;box-sizing:border-box}",
      "svg{max-width:none;height:auto;display:block}</style></head>",
      `<body>${svg}</body></html>`,
    ].join("");
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    window.open(url, "_blank", "noopener");
    // The tab loads immediately; revoking after a minute keeps memory tidy
    // without racing the navigation.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }, []);

  return (
    <div className="mermaid-block" data-state={error ? "error" : rendered ? "ready" : "loading"}>
      <div
        aria-label="Open diagram full size"
        className="mermaid-click-target"
        onClick={openFullSize}
        role="button"
        tabIndex={0}
        title="Click to open full size (browser zoom: Cmd/Ctrl + scroll)"
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openFullSize();
          }
        }}
      >
        <div ref={containerRef} />
        {/* The hint only makes sense once there is a diagram to open; before
            that the block reads as a quiet placeholder rather than an empty card. */}
        {rendered ? <span className="mermaid-open-hint">Open full size · zoom with Cmd/Ctrl + scroll</span> : !error ? <span className="mermaid-open-hint" role="status">Rendering diagram…</span> : null}
      </div>
      {error ? <pre className="mermaid-error">Diagram failed to render: {error}</pre> : null}
    </div>
  );
}
