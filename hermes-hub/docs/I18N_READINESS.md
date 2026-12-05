# i18n readiness (not translation)

Hawala is a remittance company; its staff will not all work in English, and the
likely second locale (Arabic) is RTL. Translation is deliberately deferred
until there are more than a handful of users — but every line of code written
between now and then either lowers or raises the cost of that day. This
document is the discipline that keeps the cost flat. Acceptance bar: **a
translator could start Monday without a code change to the formatting layer.**

## What exists today

- **`lib/i18n.ts`** — the single source of truth:
  - `LOCALE` (currently `"en"`) and `DIR` (derived; `"rtl"` for ar/fa/he/ur).
    `app/layout.tsx` feeds both into `<html lang dir>`. A future locale picker
    replaces the constant with a per-user value; nothing else moves.
  - `formatDate`, `formatDateTime`, `formatNumber`, `formatRelativeDeadline`,
    `formatByteSize` — cached `Intl` formatters bound to `LOCALE`.
- **English-only product copy** is a deliberate current rule (see repo
  CLAUDE.md); readiness means the *plumbing* is locale-clean, not that copy is
  extracted today.

## Rules for new code

1. **Never call `toLocaleString` / `toLocaleDateString` / hand-rolled date
   math in components.** Use the `lib/i18n.ts` helpers. If a helper is
   missing, add it there — one file owns every formatter.
   (`lib/format-time.ts` predates this and already centralizes relative
   timestamps; when locales land it should delegate to `lib/i18n.ts` — do not
   add a third place.)
2. **Logical CSS properties for anything directional.** `margin-inline-start`,
   `padding-inline`, `inset-inline-end`, `text-align: start` — never
   `left`/`right` unless the thing is genuinely physical (e.g. a drag handle
   tied to pointer position). `app/styles/completeness.css` is written this
   way as the reference.
3. **No string concatenation that assumes word order.** Prefer whole-sentence
   template strings (`` `Seen ${when}` `` is fine as one unit; building
   sentences from three concatenated fragments is not) so extraction later is
   per-sentence.
4. **Numbers users read go through `formatNumber`** — Arabic locales may render
   Eastern Arabic numerals; hardcoded `toString()` freezes Western digits in.
5. **Icons and mascot art are direction-neutral** — do not bake arrows into
   copy strings; use the lucide icon next to the text so RTL mirroring stays a
   CSS concern.

## What is deliberately NOT done yet

- No `next-intl` / dictionary files / ESLint `no-literal-strings` rule: mass
  extraction across ~35 components while sixty audit features land in parallel
  would conflict with everything. It becomes worthwhile the moment a second
  locale is real.
- No locale picker, no `ar.json`. First Arabic-speaking user cohort triggers
  that work, in this order: extraction pass → dictionary → picker → RTL visual
  QA (the CSS discipline above should make the last step short).
