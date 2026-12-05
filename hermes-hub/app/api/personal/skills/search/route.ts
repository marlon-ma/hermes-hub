import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { PersonalRuntimeError, resolvePersonalRuntimeId } from "@/lib/hermes/personal-runtime";
import { rateLimit } from "@/lib/hermes/rate-limit";
import { searchWorkerSkills, SKILL_HUB_SOURCES, type SkillHubSource } from "@/lib/hermes/worker-bridge";

export const runtime = "nodejs";

const QUERY = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,79}$/;

/**
 * GET /api/personal/skills/search?q=<text>&source=<hub source>
 *
 * Discovery over the open-source Skills Hub, run live inside the caller's
 * personal runtime. Installing what it finds goes through the existing
 * audited POST (action "install", reviewed) — this route never writes.
 */
export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (!rateLimit(`skills-search:${identity.userId}`, { limit: 20, windowSeconds: 60 })) {
      return NextResponse.json({ error: "Too many searches. Try again in a minute." }, { status: 429 });
    }
    const url = new URL(request.url);
    const query = (url.searchParams.get("q") ?? "").trim();
    if (!QUERY.test(query)) {
      return NextResponse.json({ error: "Type a word or two to search (letters, numbers, spaces)." }, { status: 400 });
    }
    const sourceParam = url.searchParams.get("source") ?? "all";
    if (!(SKILL_HUB_SOURCES as readonly string[]).includes(sourceParam)) {
      return NextResponse.json({ error: "Unknown skill source." }, { status: 400 });
    }
    const runtimeId = await resolvePersonalRuntimeId(identity);
    if (!runtimeId) {
      return NextResponse.json({ error: "Set up My Saad first — the Skills Hub is searched from your runtime." }, { status: 409 });
    }
    const results = await searchWorkerSkills({ runtimeId, query, source: sourceParam as SkillHubSource, limit: 12 });
    if (results === null) {
      return NextResponse.json({ error: "The Skills Hub could not be reached from your runtime right now." }, { status: 502 });
    }
    return NextResponse.json({ query, results }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof PersonalRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The Skills Hub search failed." }, { status: 502 });
  }
}
