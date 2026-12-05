// Shared, client-safe helpers for Company Brain releases. The composer dialog
// previews the exact manifest paths the server will write, so path derivation
// must live in one place — here — and stay free of node-only imports.

export const ITEM_KINDS = ["instruction", "knowledge", "workflow", "example"] as const;
export type BrainItemKind = (typeof ITEM_KINDS)[number];

export const ITEM_KIND_COPY: Record<BrainItemKind, string> = {
  instruction: "Always-on guidance",
  knowledge: "Reference fact",
  workflow: "Step-by-step process",
  example: "Worked example",
};

export function isItemKind(value: unknown): value is BrainItemKind {
  return typeof value === "string" && (ITEM_KINDS as readonly string[]).includes(value);
}

export function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "item";
}

// knowledge/<kind>/<version>-<slug>.md, deduplicated within a release so two
// candidates with the same title cannot overwrite each other in the volume.
export function manifestPaths(
  version: number,
  items: ReadonlyArray<{ kind: BrainItemKind; title: string }>,
): string[] {
  const seen = new Set<string>();
  return items.map((item) => {
    const base = `knowledge/${item.kind}/${version}-${slugifyTitle(item.title)}`;
    let path = `${base}.md`;
    for (let n = 2; seen.has(path); n += 1) path = `${base}-${n}.md`;
    seen.add(path);
    return path;
  });
}
