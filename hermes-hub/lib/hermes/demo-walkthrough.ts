// Fixtures for the shareable read-only demo walkthrough (/demo/<token>).
//
// FABRICATED DATA ONLY. Nothing in this file may ever be populated from
// Supabase, a runtime, or any real workspace — the demo route renders without
// authentication, so the moment real data touches these shapes the route
// becomes a data leak. Keep every name, number, and transcript invented.
//
// The story is deliberately one coherent day: one employee (Amina), her
// private Saad, one agent with runs, one approval waiting on a human, one
// shared project. That is the loop the product promises — private runtime →
// delegated work → human control → shared knowledge.

export const DEMO_EMPLOYEE = {
  name: "Amina",
  role: "Corridor operations, Cairo",
} as const;

export const DEMO_CONVERSATION = [
  { role: "user" as const, content: "We are moving the Lagos corridor to the new partner on the 14th. What breaks?" },
  { role: "assistant" as const, content: "Three things, in the order they will bite you:\n\n1. Settlement cutoff — the current partner closes at 16:00 WAT; the new one at 14:30.\n2. Reference format — they reject references longer than 16 characters (about 4% of last month's volume).\n3. Refund path — their reversal window is 5 days, not the 10 our published policy promises." },
  { role: "user" as const, content: "The refund one is the problem. What do we tell customers?" },
  { role: "assistant" as const, content: "Two honest options: match their 5-day window and update the policy, or keep promising 10 days and absorb days 6–10 ourselves. You need the tail volume number before choosing — I can pull it once the settlement export is connected." },
] as const;

export const DEMO_AGENTS = [
  { name: "Weekly Report", detail: "Pulls the numbers and drafts the Monday update.", lastRun: "Ran this morning · 8 sources" },
  { name: "Settlement Watcher", detail: "Watches partner portals for statements and files them.", lastRun: "Ran overnight · 2 statements filed" },
  { name: "Support Triage", detail: "Flags inbox items that need a human first.", lastRun: "Running now" },
] as const;

export const DEMO_APPROVAL = {
  title: "Send partner follow-up email",
  detail: "To ops@partner.example · draft ready for review",
  note: "Saad drafted it; nothing leaves until Amina approves.",
} as const;

export const DEMO_SHARED_PROJECT = {
  title: "Lagos corridor cutover — what we agreed",
  owner: "Amina",
  detail: "14 messages · shared with the corridor team, secrets redacted automatically",
} as const;
