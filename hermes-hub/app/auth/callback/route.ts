import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { safeNextPath } from "@/lib/safe-redirect";

function appOrigin(request: NextRequest) {
  return process.env.NEXT_PUBLIC_SITE_URL ?? request.nextUrl.origin;
}

function classifyOAuthRejection(message: string): string | null {
  const lower = message.toLowerCase();
  // Infrastructure failures (company runtime not ready) must not read as "you
  // are not invited" — that misdirects the employee to chase an allowlist add.
  if (lower.includes("company brain") || lower.includes("not ready")) {
    return "brain_not_ready";
  }
  if (
    lower.includes("approved hawala") ||
    lower.includes("allowlist") ||
    lower.includes("not allowed") ||
    lower.includes("signup") ||
    lower.includes("not_allowed")
  ) {
    return "not_invited";
  }
  return null;
}

export async function GET(request: NextRequest) {
  const requestUrl = new URL(request.url);
  const code = requestUrl.searchParams.get("code");
  const next = safeNextPath(requestUrl.searchParams.get("next"), appOrigin(request));

  if (code) {
    const supabase = await createClient();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) return NextResponse.redirect(new URL(next, appOrigin(request)));
    // The before_user_created signup hook rejects any email not on the Stack
    // allowlist. That is a distinct, common first-touch case — an employee not
    // invited yet — and deserves its own message rather than a generic failure.
    const reason = classifyOAuthRejection(`${error.message ?? ""} ${error.code ?? ""}`);
    if (reason) {
      return NextResponse.redirect(new URL(`/login?error=${reason}`, appOrigin(request)));
    }
  }

  // A provider-side rejection (allowlist hook, brain-not-ready) bounces back
  // with an error description and NO code, so it never reaches the branch above.
  // Read those params directly so the same classification applies.
  const providerError =
    requestUrl.searchParams.get("error_description") ||
    requestUrl.searchParams.get("error_code") ||
    requestUrl.searchParams.get("error");
  if (providerError) {
    const reason = classifyOAuthRejection(providerError);
    if (reason) {
      return NextResponse.redirect(new URL(`/login?error=${reason}`, appOrigin(request)));
    }
  }

  return NextResponse.redirect(new URL("/login?error=auth_callback", appOrigin(request)));
}
