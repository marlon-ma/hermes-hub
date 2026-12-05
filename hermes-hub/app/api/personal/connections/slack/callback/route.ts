import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { NextResponse, type NextRequest } from "next/server";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  createPersonalSlackHomeChannel,
  PersonalSlackError,
  personalSlackConfig,
  savePersonalSlackIdentity,
  sendPersonalSlackWelcome,
} from "@/lib/hermes/personal-slack";

const OAUTH_STATE_COOKIE = "hermes_slack_oauth_state";
const OAUTH_NONCE_COOKIE = "hermes_slack_oauth_nonce";
const SLACK_JWKS = createRemoteJWKSet(new URL("https://slack.com/openid/connect/keys"));

type SlackTokenResponse = {
  access_token?: unknown;
  id_token?: unknown;
  ok?: unknown;
};

type SlackUserInfo = {
  [key: string]: unknown;
  name?: unknown;
  ok?: unknown;
  sub?: unknown;
};

function appOrigin(request: NextRequest) {
  return process.env.NEXT_PUBLIC_SITE_URL ?? request.nextUrl.origin;
}

function safeEqual(left: string | undefined, right: string | null) {
  if (!left || !right) return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function finish(request: NextRequest, error?: string) {
  const destination = new URL("/connections", appOrigin(request));
  destination.searchParams.set(error ? "slackError" : "slackConnected", error || "true");
  const response = NextResponse.redirect(destination);
  response.cookies.delete(OAUTH_STATE_COOKIE);
  response.cookies.delete(OAUTH_NONCE_COOKIE);
  return response;
}

export async function GET(request: NextRequest) {
  try {
    const callback = request.nextUrl;
    const code = callback.searchParams.get("code");
    const state = callback.searchParams.get("state");
    if (callback.searchParams.has("error")) return finish(request, "oauth_denied");
    if (!code || !safeEqual(request.cookies.get(OAUTH_STATE_COOKIE)?.value, state)) {
      return finish(request, "state_mismatch");
    }

    const expectedNonce = request.cookies.get(OAUTH_NONCE_COOKIE)?.value;
    const identityPromise = requireDashboardIdentity();
    const config = personalSlackConfig();
    if (!config.clientId || !config.clientSecret) return finish(request, "not_configured");
    const redirectUri = new URL(
      "/api/personal/connections/slack/callback",
      appOrigin(request),
    ).toString();
    const tokenResponse = await fetch("https://slack.com/api/openid.connect.token", {
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });
    const token = await tokenResponse.json() as SlackTokenResponse;
    if (!tokenResponse.ok || token.ok !== true || typeof token.access_token !== "string" || typeof token.id_token !== "string") {
      return finish(request, "token_exchange_failed");
    }

    const verified = await jwtVerify(token.id_token, SLACK_JWKS, {
      audience: config.clientId,
      issuer: "https://slack.com",
    });
    if (!safeEqual(expectedNonce, typeof verified.payload.nonce === "string" ? verified.payload.nonce : null)) {
      return finish(request, "nonce_mismatch");
    }

    const userResponse = await fetch("https://slack.com/api/openid.connect.userInfo", {
      headers: { Authorization: `Bearer ${token.access_token}` },
      method: "POST",
      signal: AbortSignal.timeout(15_000),
    });
    const user = await userResponse.json() as SlackUserInfo;
    const slackUserId = user["https://slack.com/user_id"];
    const slackTeamId = user["https://slack.com/team_id"];
    if (
      !userResponse.ok || user.ok !== true ||
      typeof slackUserId !== "string" || typeof slackTeamId !== "string" ||
      verified.payload.sub !== slackUserId ||
      verified.payload["https://slack.com/team_id"] !== slackTeamId
    ) {
      return finish(request, "identity_verification_failed");
    }
    if (config.teamId && config.teamId !== slackTeamId) return finish(request, "wrong_workspace");

    const identity = await identityPromise;
    await savePersonalSlackIdentity({
      displayName: typeof user.name === "string" ? user.name : null,
      identity,
      slackTeamId,
      slackTeamName: typeof user["https://slack.com/team_name"] === "string"
        ? user["https://slack.com/team_name"] as string
        : null,
      slackUserId,
    });
    const homeChannel = await createPersonalSlackHomeChannel(identity, slackUserId);
    await sendPersonalSlackWelcome(identity, slackUserId, homeChannel?.channelId);
    return finish(request);
  } catch (error) {
    // This flow has eight distinct failure points and used to collapse all of
    // them into `callback_failed` with no log line, which made a real failure
    // undiagnosable from either the UI or journald. PersonalSlackError already
    // carries a precise code and the UI already has copy for each one — pass it
    // through. Only the code and error name are logged: the id_token, the
    // access_token and the client secret must never reach journald.
    if (error instanceof PersonalSlackError) {
      console.error("slack_callback_failed", { code: error.code });
      return finish(request, error.code);
    }
    console.error("slack_callback_failed", {
      code: "callback_failed",
      name: error instanceof Error ? error.name : typeof error,
      reason: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
    return finish(request, "callback_failed");
  }
}
