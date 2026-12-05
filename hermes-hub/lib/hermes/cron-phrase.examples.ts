/**
 * Edge-case examples for the cron phrase formatter and the UTC conversion.
 *
 * There is no TS test runner in this repo, so these are exercised two ways:
 * 1. Typecheck-time: this file compiles with the real module types, so any
 *    signature drift breaks `pnpm typecheck`.
 * 2. Runtime: `runCronPhraseExamples()` throws on the first mismatch. Node can
 *    execute it directly with type stripping (see the note at the bottom) —
 *    validated against node 26 during development.
 *
 * Never imported by application code; nothing here ships in a bundle.
 */

import { convertCronToUtc, cronEquals, humanizeCron, timezoneObservesDst } from "@/lib/hermes/cron-phrase";

type PhraseExample = { expression: string; expect: string | null };

export const PHRASE_EXAMPLES: readonly PhraseExample[] = [
  { expression: "0 9 * * *", expect: "Every day at 09:00" },
  { expression: "30 7 * * *", expect: "Every day at 07:30" },
  { expression: "0 9 * * 1-5", expect: "Weekdays at 09:00" },
  { expression: "0 9 * * 1", expect: "Every Monday at 09:00" },
  { expression: "0 9 * * 0,6", expect: "Weekends at 09:00" },
  { expression: "0 9 * * 2,4", expect: "Every Tuesday, Thursday at 09:00" },
  { expression: "0 9 1 * *", expect: "Monthly on day 1 at 09:00" },
  { expression: "*/15 * * * *", expect: "Every 15 minutes" },
  { expression: "0 */6 * * *", expect: "Every 6 hours" },
  { expression: "0 * * * *", expect: "Every hour" },
  // Honest fallbacks — a wrong sentence is worse than the raw expression.
  { expression: "0 9 * 3 *", expect: null }, // month-constrained
  { expression: "5 4 */2 * *", expect: null }, // day steps
  { expression: "0 9,17 * * *", expect: null }, // hour lists
  { expression: "not a cron", expect: null },
  { expression: "0 9 * *", expect: null }, // four fields
  { expression: "60 9 * * *", expect: null }, // minute out of range
];

type UtcExample = {
  expression: string;
  timezone: string;
  /** UTC instant to evaluate the offset at (DST matters). */
  at: string;
  expect: string | null;
};

export const UTC_EXAMPLES: readonly UtcExample[] = [
  // Berlin summer (UTC+2): 09:00 local = 07:00 UTC — the live drift case.
  { expression: "0 9 * * 1-5", timezone: "Europe/Berlin", at: "2026-08-07T12:00:00Z", expect: "0 7 * * 1-5" },
  // Berlin winter (UTC+1): same manifest, different UTC hour.
  { expression: "0 9 * * 1-5", timezone: "Europe/Berlin", at: "2026-01-15T12:00:00Z", expect: "0 8 * * 1-5" },
  // UTC manifest converts to itself.
  { expression: "30 6 * * *", timezone: "UTC", at: "2026-08-07T12:00:00Z", expect: "30 6 * * *" },
  // Kolkata's half-hour offset shifts minutes too: 09:30 IST = 04:00 UTC.
  { expression: "30 9 * * *", timezone: "Asia/Kolkata", at: "2026-08-07T12:00:00Z", expect: "0 4 * * *" },
  // Crossing midnight with a free day field wraps the hour.
  { expression: "0 1 * * *", timezone: "Asia/Tokyo", at: "2026-08-07T12:00:00Z", expect: "0 16 * * *" },
  // Crossing midnight with a constrained day field would move the day → refuse.
  { expression: "0 1 * * 1", timezone: "Asia/Tokyo", at: "2026-08-07T12:00:00Z", expect: null },
  // Steps cannot be shifted.
  { expression: "*/15 * * * *", timezone: "Europe/Berlin", at: "2026-08-07T12:00:00Z", expect: null },
  // Unknown zone name resolves to nothing rather than a guess.
  { expression: "0 9 * * *", timezone: "Mars/Olympus", at: "2026-08-07T12:00:00Z", expect: null },
];

export function runCronPhraseExamples(): void {
  for (const example of PHRASE_EXAMPLES) {
    const got = humanizeCron(example.expression);
    if (got !== example.expect) {
      throw new Error(`humanizeCron(${JSON.stringify(example.expression)}) = ${JSON.stringify(got)}, expected ${JSON.stringify(example.expect)}`);
    }
  }
  for (const example of UTC_EXAMPLES) {
    const got = convertCronToUtc(example.expression, example.timezone, new Date(example.at));
    if (got !== example.expect) {
      throw new Error(`convertCronToUtc(${JSON.stringify(example.expression)}, ${example.timezone}) = ${JSON.stringify(got)}, expected ${JSON.stringify(example.expect)}`);
    }
  }
  if (!timezoneObservesDst("Europe/Berlin", 2026)) throw new Error("Berlin observes DST");
  if (timezoneObservesDst("Asia/Kolkata", 2026)) throw new Error("Kolkata does not observe DST");
  if (timezoneObservesDst("UTC", 2026)) throw new Error("UTC does not observe DST");
  if (!cronEquals("0 9 * * *", "0  9 * * *")) throw new Error("whitespace-insensitive equality");
  if (cronEquals("0 9 * * *", "0 8 * * *")) throw new Error("different hours are not equal");
}

// Standalone run (validated during development):
//   cp lib/hermes/cron-phrase.ts lib/hermes/cron-phrase.examples.ts <tmp>/
//   sed -i '' 's#@/lib/hermes/cron-phrase#./cron-phrase.ts#' <tmp>/cron-phrase.examples.ts
//   node -e 'import("<tmp>/cron-phrase.examples.ts").then(m => { m.runCronPhraseExamples(); console.log("ok"); })'
