import { NextResponse, type NextRequest } from "next/server";
import { type CompanyIntegrationProvider } from "@/lib/hermes/company-integrations";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { runPrivateConnection } from "@/lib/hermes/connection-broker";

const OAUTH_PROVIDERS = new Set<CompanyIntegrationProvider>(["github", "notion"]);

function appOrigin(request: NextRequest) {
  return process.env.NEXT_PUBLIC_SITE_URL ?? request.nextUrl.origin;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ provider: string }> },
) {
  const { provider: rawProvider } = await context.params;
  const destination = new URL("/company-settings", appOrigin(request));
  if (!OAUTH_PROVIDERS.has(rawProvider as CompanyIntegrationProvider)) {
    destination.searchParams.set("integrationError", "unsupported_provider");
    return NextResponse.redirect(destination);
  }
  const provider = rawProvider as CompanyIntegrationProvider;
  destination.searchParams.set("provider", provider);
  try {
    const identity = await requireCompanyBrainOperator();
    const callback = new URL(request.url);
    const state = callback.searchParams.get("state");
    const code = callback.searchParams.get("code");
    const providerError = callback.searchParams.get("error");
    if (!state || (!code && !providerError)) {
      destination.searchParams.set("integrationError", "invalid_callback");
      return NextResponse.redirect(destination);
    }
    await runPrivateConnection({
      identity,
      kind: "company",
      operation: "authorize_complete",
      provider,
      request: { callback_url: callback.toString() },
      workspaceMode: "company",
    });
    destination.searchParams.set("integrationSuccess", provider);
    return NextResponse.redirect(destination);
  } catch {
    destination.searchParams.set("integrationError", "callback_failed");
    return NextResponse.redirect(destination);
  }
}
