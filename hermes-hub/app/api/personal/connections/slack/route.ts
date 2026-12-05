import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  assertPersonalRuntimeReady,
  disconnectPersonalSlack,
  PersonalSlackError,
  personalSlackConfig,
} from "@/lib/hermes/personal-slack";

const OAUTH_STATE_COOKIE = "hermes_slack_oauth_state";
const OAUTH_NONCE_COOKIE = "hermes_slack_oauth_nonce";

function appOrigin(request: NextRequest) {
  return process.env.NEXT_PUBLIC_SITE_URL ?? request.nextUrl.origin;
}

function connectionDestination(request: NextRequest, error?: string) {
  const destination = new URL("/connections", appOrigin(request));
  if (error) destination.searchParams.set("slackError", error);
  return destination;
}

export async function GET(request: NextRequest) {
  try {
    const identity = await requireDashboardIdentity();
    await assertPersonalRuntimeReady(identity);
    const config = personalSlackConfig();
    if (!config.configured || !config.clientId) {
      return NextResponse.redirect(connectionDestination(request, "not_configured"));
    }

    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const redirectUri = new URL(
      "/api/personal/connections/slack/callback",
      appOrigin(request),
    ).toString();
    const authorization = new URL("https://slack.com/openid/connect/authorize");
    authorization.searchParams.set("response_type", "code");
    authorization.searchParams.set("scope", "openid profile email");
    authorization.searchParams.set("client_id", config.clientId);
    authorization.searchParams.set("redirect_uri", redirectUri);
    authorization.searchParams.set("state", state);
    authorization.searchParams.set("nonce", nonce);
    if (config.teamId) authorization.searchParams.set("team", config.teamId);

    const response = NextResponse.redirect(authorization);
    const cookieOptions = {
      httpOnly: true,
      maxAge: 600,
      path: "/",
      sameSite: "lax" as const,
      secure: process.env.NODE_ENV === "production",
    };
    response.cookies.set(OAUTH_STATE_COOKIE, state, cookieOptions);
    response.cookies.set(OAUTH_NONCE_COOKIE, nonce, cookieOptions);
    return response;
  } catch (error) {
    if (error instanceof PersonalSlackError) {
      return NextResponse.redirect(connectionDestination(request, error.code));
    }
    console.error("personal_slack_oauth_start_failed", error instanceof Error ? error.name : "UnknownError");
    return NextResponse.redirect(connectionDestination(request, "start_failed"));
  }
}

export async function DELETE() {
  try {
    const identity = await requireDashboardIdentity();
    await disconnectPersonalSlack(identity);
    return NextResponse.json({ connected: false });
  } catch {
    return NextResponse.json({ error: "Slack could not be disconnected." }, { status: 502 });
  }
}
