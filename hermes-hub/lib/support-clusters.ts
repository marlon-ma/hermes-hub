import type { CustomerSupportCase } from "@/lib/intercom/customer-support";

export type SupportClusterId = "kyc" | "accounts" | "cards" | "transfers" | "other";

export type SupportCluster = {
  cases: CustomerSupportCase[];
  description: string;
  id: SupportClusterId;
  label: string;
};

export type SupportClusterStats = {
  open: number;
  total: number;
  unread: number;
  waiting: number;
};

export function clusterStats(cluster: SupportCluster): SupportClusterStats {
  let open = 0;
  let waiting = 0;
  let unread = 0;
  for (const supportCase of cluster.cases) {
    if (supportCase.open) open += 1;
    if (supportCase.open && supportCase.waitingSince) waiting += 1;
    if (!supportCase.read) unread += 1;
  }
  return { open, total: cluster.cases.length, unread, waiting };
}

const CLUSTER_RULES: Array<{
  description: string;
  id: SupportClusterId;
  label: string;
  tagTokens: string[];
  test: RegExp;
}> = [
  {
    id: "kyc",
    label: "KYC & verification",
    description: "Identity checks, document uploads, review status.",
    tagTokens: ["kyc", "identity", "verification", "document", "onboarding"],
    test: /kyc|identit|verification|verify|address|document|证件|验证|身份|审核|otp|code/i,
  },
  {
    id: "accounts",
    label: "USD / account access",
    description: "Virtual accounts, currency availability, eligibility.",
    tagTokens: ["usd", "account", "virtual", "currency", "eligib"],
    test: /usd|eur|virtual account|account|currency|币种|账户|开通|virtual/i,
  },
  {
    id: "cards",
    label: "Cards & payments",
    description: "Card issuance, recharges, payment declines.",
    tagTokens: ["card", "payment", "recharge"],
    test: /card|payment|recharge|充值|卡|支付|declined/i,
  },
  {
    id: "transfers",
    label: "Transfers & withdrawals",
    description: "Sending, withdrawing, refunds, settlement timing.",
    tagTokens: ["transfer", "withdraw", "refund", "settlement"],
    test: /transfer|withdraw|refund|提现|转账|退款|settlement/i,
  },
];

export function clusterCases(cases: CustomerSupportCase[]): SupportCluster[] {
  const buckets = new Map<SupportClusterId, CustomerSupportCase[]>();
  const other: CustomerSupportCase[] = [];
  for (const supportCase of cases) {
    // Intercom's own tags win when present — the agent already sorted the case.
    const tagRule = (supportCase.tags ?? []).length > 0
      ? CLUSTER_RULES.find((rule) =>
          supportCase.tags!.some((tag) =>
            rule.tagTokens.some((token) => tag.toLowerCase().includes(token)),
          ),
        )
      : undefined;
    if (tagRule) {
      const bucket = buckets.get(tagRule.id) ?? [];
      bucket.push(supportCase);
      buckets.set(tagRule.id, bucket);
      continue;
    }
    const haystack = `${supportCase.subject} ${supportCase.preview} ${supportCase.customer}`;
    const rule = CLUSTER_RULES.find((candidate) => candidate.test.test(haystack));
    if (!rule) {
      other.push(supportCase);
      continue;
    }
    const bucket = buckets.get(rule.id) ?? [];
    bucket.push(supportCase);
    buckets.set(rule.id, bucket);
  }
  const clusters = CLUSTER_RULES.map((rule) => ({
    cases: buckets.get(rule.id) ?? [],
    description: rule.description,
    id: rule.id,
    label: rule.label,
  }));
  if (other.length > 0) {
    clusters.push({
      cases: other,
      description: "Too short or unclear to classify reliably.",
      id: "other",
      label: "Unclassified",
    });
  }
  return clusters.filter((cluster) => cluster.cases.length > 0);
}

// ---------------------------------------------------------------------------
// Preview fixtures: mirror the real read-only diagnosis so the console is
// reviewable on a laptop without Intercom/Supabase.
// ---------------------------------------------------------------------------

const PREVIEW_THEMES: Record<SupportClusterId, { count: number; open: number; subjects: string[]; previews: string[] }> = {
  kyc: {
    count: 99,
    open: 45,
    subjects: [
      "Verification still under review",
      "Document upload keeps failing",
      "Address proof rejected — what counts?",
      "OTP not arriving during verification",
      "Review status stuck for a week",
    ],
    previews: [
      "Customer says KYC shows under review for several days and asks when it will finish.",
      "Upload fails on the last step; no error shown.",
      "Asked which documents are accepted for address proof.",
      "SMS code never arrives during identity verification.",
      "Status unchanged for a week; needs clarity on next step.",
    ],
  },
  accounts: {
    count: 80,
    open: 14,
    subjects: [
      "When is USD account available?",
      "EUR account not opening",
      "Not eligible for virtual account — why?",
      "Provider unavailable in my region",
    ],
    previews: [
      "Asked when USD virtual accounts will be available.",
      "EUR account creation stops at eligibility.",
      "Sees 'not eligible' and wants the reason.",
      "Region shows no available provider for USD.",
    ],
  },
  cards: {
    count: 27,
    open: 6,
    subjects: [
      "Card payment declined",
      "Card application stuck",
      "Recharge not reflecting",
    ],
    previews: [
      "Card declined at checkout; wants to know why.",
      "Card application stuck after verification.",
      "Recharge completed but balance not updated.",
    ],
  },
  transfers: {
    count: 22,
    open: 5,
    subjects: [
      "Withdrawal taking longer than expected",
      "Transfer fee question",
      "Refund for delayed transfer",
    ],
    previews: [
      "Asks about withdrawal timing.",
      "Wants transfer fee breakdown.",
      "Delayed transfer — asks about refund policy.",
    ],
  },
  other: {
    count: 240,
    open: 55,
    subjects: ["General question", "Help needed", "Account inquiry"],
    previews: ["Message too short to classify.", "Follow-up question.", "Needs general help."],
  },
};

function previewCase(
  cluster: SupportClusterId,
  index: number,
  updatedAt: string,
  open: boolean,
): CustomerSupportCase {
  const theme = PREVIEW_THEMES[cluster];
  const subject = theme.subjects[index % theme.subjects.length];
  const preview = theme.previews[index % theme.previews.length];
  return {
    channel: "Intercom",
    customer: `Customer ${String.fromCharCode(65 + (index % 26))}${index + 1}`,
    id: `preview-${cluster}-${index}`,
    open,
    preview,
    priority: index % 5 === 0 ? "High" : "Normal",
    read: index % 3 !== 0,
    state: open ? "open" : "closed",
    subject,
    ...(index % 3 === 0 ? { tags: [PREVIEW_THEMES[cluster].subjects[0]] } : {}),
    updatedAt,
    waitingSince: open && index % 4 === 0 ? updatedAt : null,
  };
}

export function previewClusters(): SupportCluster[] {
  const now = Date.now();
  const clusters: SupportCluster[] = [];
  for (const [id, theme] of Object.entries(PREVIEW_THEMES) as Array<[SupportClusterId, typeof PREVIEW_THEMES[SupportClusterId]]>) {
    const cases: CustomerSupportCase[] = [];
    for (let index = 0; index < theme.count; index += 1) {
      const minutesAgo = (index * 47 + 90) % (60 * 24 * 14);
      cases.push(previewCase(id, index, new Date(now - minutesAgo * 60_000).toISOString(), index < theme.open));
    }
    const rule = CLUSTER_RULES.find((candidate) => candidate.id === id);
    clusters.push({
      cases,
      description: rule?.description ?? "Too short or unclear to classify reliably.",
      id,
      label: rule?.label ?? "Unclassified",
    });
  }
  return clusters;
}

export type SupportAnalysis = {
  code: string[];
  data: string[];
  reply: string;
  sentry: string[];
};

/** Mirrors what the read-only four-way diagnosis found on 2026-08-10, so the
 *  console's analysis panel is reviewable without running the runtime. */
export const SUPPORT_ANALYSIS_FIXTURES: Record<SupportClusterId, SupportAnalysis> = {
  kyc: {
    sentry: [
      "Saudi postal-code validation fails on Fern profile updates (high priority, last seen 8/9)",
      "WhatsApp OTP Edge Function returns 502, blocking verification (last seen 8/9)",
      "“No KYC data on file”, progress-save failures, document-number validation errors (unresolved)",
    ],
    code: [
      "KYC frontend distinguishes approved / exited / submitted / SDK error — submitted ≠ approved",
      "No public GitHub issue matched in Stack-Inc/mobile",
    ],
    data: [
      "Fern: UNDER_REVIEW 2,036 · NEEDS_ADDITIONAL_INFORMATION 1,524 (updated 11/4 in last 24h)",
      "Noah: needs_information 2,161 · pending 320 (all 320 pending touched in last 24h)",
      "Rain: needsVerification 31 · pending 72 · pending_review 19",
    ],
    reply:
      "Acknowledge and confirm the review is in progress; ask the customer to retry in-app and submit clear, complete, unexpired documents per the prompts. Do not promise a review time; escalate long-stuck cases to manual review.",
  },
  accounts: {
    sentry: [
      "Noah virtual-account creation fails (high priority, last seen 8/9)",
      "Some regions: provider paused, USD virtual account creation blocked by validation",
    ],
    code: [
      "USD routing: existing account → region route → requires Rain or Noah KYC approval",
      "Default prefers Rain, falls back to Noah in restricted regions; some countries have no USD route",
    ],
    data: [
      "bank_accounts: +64 in window (USD 16 / EUR 14); provider field empty — not proof of activation",
      "Noah historical accounts: SWIFT 6,008 · SEPA 4,348 · ACH 1 (no timestamps/status)",
    ],
    reply:
      "Explain USD availability depends on region route, provider, and KYC status. Do not promise immediate opening or bypass eligibility; ask for the country and current app state.",
  },
  cards: {
    sentry: [
      "Rain automation creation failed: 403 Forbidden (HAWALA-MOBILE-1J5)",
    ],
    code: [
      "createVirtualAccount path in supabase/functions/_shared/rain/createVirtualAccount.ts",
    ],
    data: [
      "Last 7 days Rain card transactions: 4,681 total — 2,858 declined · 1,182 completed · 541 authorized",
      "High decline rate is aggregate-only; not yet tied to individual cards",
    ],
    reply:
      "Confirm whether the issue is issuance, recharge, payment, or withdrawal; for declines ask for the time window and operation type — do not present the aggregate decline rate as a platform outage.",
  },
  transfers: {
    sentry: [
      "No high-priority transfer/withdrawal error surfaced in the last 14 days",
    ],
    code: [
      "Withdrawal execution intents: 32 completed · 2 failed · 2 processing",
    ],
    data: [
      "Approved Company Brain knowledge: partner settlement windows (US ACH weekdays; EU SEPA 2h 24/7)",
      "Approved refund policy: >48h delay → full fee refund without approval; >5 business days → escalate",
    ],
    reply:
      "Reference the settlement windows for timing questions and the refund policy for delayed transfers; escalate principal delays past 5 business days.",
  },
  other: {
    sentry: [],
    code: [],
    data: [],
    reply: "Classify the message first — most unclassified cases need one clarifying question.",
  },
};

export function analysisToText(analysis: SupportAnalysis): string {
  const lines: string[] = [];
  lines.push("## Sentry");
  lines.push(...(analysis.sentry.length > 0 ? analysis.sentry : ["No Sentry signals found."]));
  lines.push("", "## GitHub / code");
  lines.push(...(analysis.code.length > 0 ? analysis.code : ["No code-side signal found."]));
  lines.push("", "## Data");
  lines.push(...(analysis.data.length > 0 ? analysis.data : ["No data-side signal found."]));
  lines.push("", "## Suggested reply");
  lines.push(analysis.reply);
  return lines.join("\n");
}
