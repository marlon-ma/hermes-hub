/**
 * Loads the shared UI primitives (components/ui) for the single-file test
 * harnesses in this directory, which compile one module at a time and reject
 * any `require` they were not told about. Every primitive is real code, so
 * tests render the same markup as the app; only the third-party edges are
 * stubbed (next/link → <a>, lucide icons → <span>).
 *
 * Paths are relative to lib/hermes/, where every caller lives.
 */
import * as React from "react";
import * as jsx from "react/jsx-runtime";

type ModuleAt = (path: string, dependencies: Record<string, unknown>) => Promise<Record<string, unknown>>;

export async function loadUiPrimitives(moduleAt: ModuleAt): Promise<Record<string, unknown>> {
  const edges = {
    react: React,
    "react/jsx-runtime": jsx,
    "next/link": { __esModule: true, default: "a" },
    "lucide-react": { ChevronDown: "span", Search: "span" },
  };
  const files = ["panel", "tile", "segmented-tabs", "section-header", "fields", "status"] as const;
  const modules: Record<string, Record<string, unknown>> = {};
  for (const file of files) modules[`./${file}`] = await moduleAt(`../../components/ui/${file}.tsx`, edges);
  return moduleAt("../../components/ui/index.ts", modules);
}
