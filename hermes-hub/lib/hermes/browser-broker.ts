/**
 * Pure policy boundary for a future Browser Broker implementation.
 * Browser cookies and provider credentials are intentionally absent from every type here.
 */
export type BrowserActionLevel = 0 | 1 | 2 | 3;

export type BrowserPolicy = {
  allowSharedLiveView: boolean;
  allowedDomains: string[];
  enabled: boolean;
  maximumActionLevel: BrowserActionLevel;
  maxDurationSeconds: number;
  maxSteps: number;
  requireLiveView: boolean;
};

export type BrowserRunRequest = {
  actionLevel: BrowserActionLevel;
  domain: string;
  installationId: string;
  organizationId: string;
  ownerUserId: string;
  requestSharedLiveView: boolean;
};

export type BrowserBrokerDecision =
  | { allowed: true; approvalRequired: boolean; normalizedDomain: string }
  | { allowed: false; code: "browser_disabled" | "domain_denied" | "live_view_denied" | "policy_exceeded"; reason: string };

function normalizeDomain(value: string) {
  return value.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/:?#]/, 1)[0];
}

function matchesDomain(domain: string, rule: string) {
  const normalizedRule = normalizeDomain(rule);
  if (normalizedRule.startsWith("*.")) {
    const suffix = normalizedRule.slice(2);
    return domain !== suffix && domain.endsWith(`.${suffix}`);
  }
  return domain === normalizedRule;
}

export function evaluateBrowserRun(policy: BrowserPolicy, request: BrowserRunRequest): BrowserBrokerDecision {
  if (!policy.enabled) return { allowed: false, code: "browser_disabled", reason: "Browser access is disabled for this Agent installation." };
  const normalizedDomain = normalizeDomain(request.domain);
  if (!normalizedDomain || !policy.allowedDomains.some((rule) => matchesDomain(normalizedDomain, rule))) {
    return { allowed: false, code: "domain_denied", reason: "The requested domain is outside this Agent's allowlist." };
  }
  if (request.actionLevel > policy.maximumActionLevel) {
    return { allowed: false, code: "policy_exceeded", reason: "The requested action exceeds this Agent's maximum action level." };
  }
  if (request.requestSharedLiveView && !policy.allowSharedLiveView) {
    return { allowed: false, code: "live_view_denied", reason: "Shared live view was not enabled by the browser profile owner." };
  }
  return {
    allowed: true,
    approvalRequired: request.actionLevel >= 2,
    normalizedDomain,
  };
}
