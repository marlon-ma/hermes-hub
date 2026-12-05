"use client";

import { Fragment, useMemo } from "react";

/**
 * Bionic Reading: bold the leading portion of every word so the eye can
 * skim the word stem and the brain fills in the rest. Pure text transform,
 * client-side, no dependencies.
 */
export function BionicText({
  text,
  strength = 0.55,
}: {
  text: string;
  /** Fraction of each word to bold (0.3-0.7 reads best). */
  strength?: number;
}) {
  const nodes = useMemo(() => {
    const safe = Math.min(0.75, Math.max(0.25, strength));
    return text.split(/(\s+)/).map((part, index) => {
      if (!part.trim()) return <Fragment key={index}>{part}</Fragment>;
      const match = part.match(/^([A-Za-z\u00C0-\u024F]+)(.*)$/);
      if (!match) return <Fragment key={index}>{part}</Fragment>;
      const word = match[1];
      const rest = match[2];
      const split = Math.max(1, Math.ceil(word.length * safe));
      return (
        <Fragment key={index}>
          <strong>{word.slice(0, split)}</strong>
          {word.slice(split)}
          {rest}
        </Fragment>
      );
    });
  }, [text, strength]);
  return <>{nodes}</>;
}
