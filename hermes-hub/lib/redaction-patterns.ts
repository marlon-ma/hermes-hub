// Shared redaction patterns — imported by BOTH the client (live preview in
// CompanyPublishDialog) and the server (enforcement in company-learning.ts and
// project sharing), so the preview a submitter sees and the text that is
// actually stored can never drift apart. Deliberately NOT "server-only": this
// module holds regexes, not secrets.
//
// This is a warning mechanism, not a security control. It catches the shapes
// people paste by accident — it will not catch a password typed as prose. The
// point is that the person sharing gets told what is in their own transcript
// before they hand it over. Replacement tokens are typed ([REDACTED:card],
// [REDACTED:email], …) so a reviewer can judge severity at a glance.

export type RedactionKind =
  | "key"
  | "token"
  | "jwt"
  | "email"
  | "iban"
  | "card"
  | "phone";

export const REDACTION_TOKEN_RE = /\[REDACTED:[a-z]+\]/g;

/** Luhn check for card PANs — a digit run alone is not evidence. Never rely on
 *  the regex without this. */
export function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (value < 0 || value > 9) return false;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

/** ISO 7064 mod-97 checksum — cuts IBAN false positives (flight numbers,
 *  order ids) down to actual account numbers. */
export function ibanValid(candidate: string): boolean {
  const compact = candidate.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const value = char >= "0" && char <= "9" ? char : String(char.charCodeAt(0) - 55);
    for (const digit of value) {
      remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
    }
  }
  return remainder === 1;
}

type PatternSpec = {
  kind: RedactionKind;
  pattern: RegExp;
  /** Optional post-match validation; a failed check leaves the text alone. */
  validate?: (match: string) => boolean;
};

// Order matters: structured secrets (PEM, JWT, provider keys) go before the
// generic shapes so a JWT is labelled jwt, not swallowed by the Bearer rule.
const PATTERNS: PatternSpec[] = [
  { kind: "key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: "key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: "key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "key", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "key", pattern: /\b(?:sk|sb|ghp|github_pat)_[A-Za-z0-9_-]{12,}\b/g },
  { kind: "token", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi },
  { kind: "email", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: "iban", pattern: /\b[A-Z]{2}\d{2}[ ]?(?:[A-Z0-9][ ]?){11,30}\b/g, validate: ibanValid },
  {
    kind: "card",
    // 13-19 digits allowing space/dash separators, gated on Luhn.
    pattern: /\b(?:\d[ -]?){12,18}\d\b/g,
    validate: (match) => luhnValid(match.replace(/[ -]/g, "")),
  },
  // Softer treatment on purpose: an E.164-looking number is only "possible".
  { kind: "phone", pattern: /\+[1-9]\d{7,14}\b/g },
];

export type RedactionResult = {
  redacted: string;
  replacements: number;
  /** Per-kind counts so the UI can say what was caught, not just how many. */
  counts: Partial<Record<RedactionKind, number>>;
};

export function redactContent(content: string): RedactionResult {
  let redacted = content;
  let replacements = 0;
  const counts: Partial<Record<RedactionKind, number>> = {};
  for (const spec of PATTERNS) {
    redacted = redacted.replace(spec.pattern, (match) => {
      if (spec.validate && !spec.validate(match)) return match;
      replacements += 1;
      counts[spec.kind] = (counts[spec.kind] ?? 0) + 1;
      return `[REDACTED:${spec.kind}]`;
    });
  }
  return { redacted, replacements, counts };
}

export const REDACTION_KIND_LABELS: Record<RedactionKind, string> = {
  key: "API or provider key",
  token: "bearer token",
  jwt: "JWT",
  email: "email address",
  iban: "IBAN",
  card: "card number",
  phone: "possible phone number",
};
