import { NextResponse } from "next/server";
import {
  CompanyLearningError,
  submitCompanyLearningCandidate,
} from "@/lib/hermes/company-learning";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import type { RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";

export const runtime = "nodejs";

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,80}$/;

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const body = (await request.json()) as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const summary = typeof body.summary === "string" ? body.summary.trim() : "";
    const content = typeof body.content === "string" ? body.content.trim() : "";
    const conversationId = typeof body.conversationId === "string" ? body.conversationId : "";
    const workspaceMode: RuntimeWorkspaceMode = body.workspaceMode === "personal" ? "personal" : "company";
    // Attribution consent: absent (older clients) means credited — matching the
    // dialog's checked-by-default — and only an explicit false anonymizes.
    const credit = body.credit !== false;

    if (!CONVERSATION_ID.test(conversationId)) {
      return NextResponse.json({ error: "Invalid source conversation." }, { status: 400 });
    }
    if (!title || title.length > 160 || !summary || summary.length > 1000) {
      return NextResponse.json({ error: "Add a concise title and summary." }, { status: 400 });
    }
    if (!content || content.length > 20_000) {
      return NextResponse.json({ error: "Learning content must be between 1 and 20,000 characters." }, { status: 400 });
    }

    const candidate = await submitCompanyLearningCandidate({
      content,
      conversationId,
      credit,
      identity,
      summary,
      title,
      workspaceMode,
    });
    return NextResponse.json({ candidate }, { status: 201 });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof CompanyLearningError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "This learning could not be submitted." }, { status: 502 });
  }
}
