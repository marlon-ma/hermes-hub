import { type NextRequest, NextResponse } from "next/server";
import { originGuardBlocks, rateLimit } from "@/lib/hermes/rate-limit";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { updateSession } from "@/lib/supabase/proxy";
import { channelBearer, isChannelRequest } from "@/lib/hermes/channel-auth";

// Best-effort client IP for edge rate limiting. The Hub sits behind a proxy
// that sets x-forwarded-for; fall back to x-real-ip, then a shared bucket.
function clientIp(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

export async function proxy(request: NextRequest) {
  if (!hasSupabaseConfig) return;
  const { pathname } = request.nextUrl;

  // 1) Allowlist FIRST — these authenticate by HMAC/secret (or are public) and
  // cannot carry a Supabase session, so they MUST bypass the origin check and
  // updateSession. Slack cannot carry a Supabase browser session; these
  // endpoints authenticate every request with Slack's timestamped HMAC
  // signature inside the route. (/api/slack/personal/health is deliberately
  // NOT here — it serves the Hub under the normal session.) Every new Slack
  // webhook path must be listed or Slack gets 307'd to the login page.
  if (
    pathname === "/api/slack/personal/events"
    || pathname === "/api/slack/personal/interactions"
    || pathname === "/api/slack/personal/commands"
    // Event-trigger ingress: callers hold a per-trigger secret verified inside
    // the route; external services cannot carry a session either.
    || pathname.startsWith("/api/hooks/")
    // Composio trigger webhooks authenticate with an HMAC signature verified
    // inside the route (lib/composio/triggers.ts); no browser session exists.
    || pathname === "/api/webhooks/composio"
    // Live-view gateway revalidates owner/session with a server-only secret.
    || pathname === "/api/browser/live-view/authorize"
    // A2A front door: external agents hold a Hub-issued peer token checked
    // inside the route (lib/hermes/a2a.ts); agent cards are public by design.
    || pathname.startsWith("/api/a2a/")
    // Best-effort client error reports can fire for logged-out users.
    || pathname === "/api/observability/client-error"
    // PWA manifest is fetched by the browser without credentials; the demo
    // walkthrough is token-gated inside the route (fabricated data only).
    || pathname === "/manifest.webmanifest"
    || pathname.startsWith("/demo/")
  ) {
    // Per-IP edge rate limiting for the two UNauthenticated allowlisted
    // endpoints that have no other gate. rateLimit() is in-process /
    // per-instance (single droplet today) — acceptable as a first line; move
    // to shared storage if the Hub ever runs more than one replica.
    if (pathname.startsWith("/api/hooks/")) {
      if (!rateLimit(`hooks:${clientIp(request)}`, { limit: 60, windowSeconds: 60 })) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
    } else if (pathname === "/api/observability/client-error") {
      if (!rateLimit(`client-error:${clientIp(request)}`, { limit: 120, windowSeconds: 60 })) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
    } else if (pathname === "/api/webhooks/composio") {
      if (!rateLimit(`composio-webhook:${clientIp(request)}`, { limit: 120, windowSeconds: 60 })) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
    } else if (pathname.startsWith("/api/a2a/")) {
      if (!rateLimit(`a2a:${clientIp(request)}`, { limit: 120, windowSeconds: 60 })) {
        return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      }
    }
    return NextResponse.next();
  }

  // 2) Central CSRF/origin choke point. Every cookie-authed API mutation that
  // is NOT on the webhook allowlist above passes through here, so individual
  // routes no longer have to remember to call crossOriginBlocked(). GET/HEAD
  // and same-origin app fetches are untouched; a cross-origin browser mutation
  // (Origin header present and mismatched) is rejected before updateSession.
  if (originGuardBlocks(request, pathname)) {
    return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
  }

  if (request.headers.has("authorization")) {
    if (!isChannelRequest(pathname, request.method)) {
      return NextResponse.json({ error: "Bearer access is not available for this route." }, { status: 403 });
    }
    let bearer: string | undefined;
    try { bearer = channelBearer(request.headers.get("authorization")); }
    catch { return NextResponse.json({ error: "Invalid bearer credential." }, { status: 401 }); }
    // Many Moxie users share one relay egress IP. Give each selected session
    // its own read quota without retaining the credential in limiter keys.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bearer));
    const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    if (!rateLimit(`channel:${fingerprint}`, { limit: 180, windowSeconds: 60 })) {
      return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    }
    // The allowlisted handlers all call requireDashboardIdentity, which verifies
    // the JWT and active membership. Database reads/writes retain bearer RLS.
    // Do not redirect native traffic to HTML login or read a browser session.
    return NextResponse.next();
  }
  return updateSession(request);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
