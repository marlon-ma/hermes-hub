import { NextResponse, type NextRequest } from "next/server";
import {
  CompanyIntegrationError,
  type CompanyIntegrationOperation,
  type CompanyIntegrationProvider,
} from "@/lib/hermes/company-integrations";
import { requireCompanyBrainOperator } from "@/lib/hermes/company-brain-access";
import { DashboardAuthError } from "@/lib/hermes/dashboard-identity";
import { ConnectionBrokerError, runPrivateConnection } from "@/lib/hermes/connection-broker";

const PROVIDERS = new Set<CompanyIntegrationProvider>(["github", "notion", "intercom"]);

function callbackUrl(request: NextRequest, provider: CompanyIntegrationProvider) {
  const configuredOrigin = process.env.NEXT_PUBLIC_SITE_URL;
  if (!configuredOrigin && process.env.NODE_ENV === "production") {
    throw new CompanyIntegrationError("Company OAuth callback is not configured.", 503);
  }
  return new URL(
    `/api/company-brain/integrations/${provider}/callback`,
    configuredOrigin ?? request.nextUrl.origin,
  ).toString();
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ provider: string }> },
) {
  try {
    const [{ provider: rawProvider }, identity, body] = await Promise.all([
      context.params,
      requireCompanyBrainOperator(),
      request.json() as Promise<Record<string, unknown>>,
    ]);
    if (!PROVIDERS.has(rawProvider as CompanyIntegrationProvider)) {
      return NextResponse.json({ error: "Unsupported integration provider." }, { status: 404 });
    }
    const provider = rawProvider as CompanyIntegrationProvider;
    const action = body.action;
    let operation: CompanyIntegrationOperation;
    let jobRequest: Record<string, unknown> = {};
    if (action === "status") operation = "status";
    else if (action === "revoke") operation = "revoke";
    else if (action === "set_enabled" && typeof body.enabled === "boolean") {
      operation = "set_enabled";
      jobRequest = { enabled: body.enabled };
    }
    else if (action === "authorize" && provider !== "intercom") {
      operation = "authorize_start";
      jobRequest = { redirect_uri: callbackUrl(request, provider) };
    } else if (action === "connect_token" && (provider === "github" || provider === "notion")) {
      const token = body.token;
      if (typeof token !== "string" || token.length < 20 || token.length > 4096 || /\s/.test(token)) {
        return NextResponse.json({ error: "Enter a valid access token." }, { status: 400 });
      }
      operation = "connect_token";
      jobRequest = { token };
    } else {
      return NextResponse.json({ error: "Invalid connection action." }, { status: 400 });
    }

    const result = await runPrivateConnection({
      identity, kind: "company", operation, provider, request: jobRequest, workspaceMode: "company",
    });
    return NextResponse.json({ operation, result });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof CompanyIntegrationError || error instanceof ConnectionBrokerError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Company integration request failed." }, { status: 502 });
  }
}
