import type { CSSProperties } from "react";

// A personal Agent has no stored avatar — we derive one that stays the same
// across re-registration by hashing a stable seed (the display name) into a
// hue. The glyph is the first grapheme of the name; saturation and lightness
// live in CSS so they can shift per theme. Nothing here touches storage.

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function firstGrapheme(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "?";
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const [first] = new Intl.Segmenter().segment(trimmed);
    if (first) return first.segment.toUpperCase();
  }
  return (Array.from(trimmed)[0] ?? "?").toUpperCase();
}

export function AgentAvatar({
  name,
  size = 32,
  slug,
}: {
  name: string;
  size?: 20 | 32 | 44;
  slug?: string;
}) {
  const hue = fnv1a((slug ?? name).trim().toLowerCase()) % 360;
  return (
    <span
      aria-hidden="true"
      className="agent-identity-avatar"
      style={{ "--agent-hue": hue, width: size, height: size, fontSize: Math.round(size * 0.42) } as CSSProperties}
    >
      {firstGrapheme(name)}
    </span>
  );
}
