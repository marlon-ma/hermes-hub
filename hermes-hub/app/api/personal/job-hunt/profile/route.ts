import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { requireJobHuntAccess } from "@/lib/hermes/job-hunt-access";
import { recordAuditEvent } from "@/lib/hermes/audit";
import { ATS_BROWSER_DOMAINS, PROFILE_COLUMNS, toProfile } from "@/lib/hermes/job-hunt";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const MAX_LIST = 40;
const MAX_ENTRY = 120;
const MAX_ANSWERS = 60;
const MAX_ANSWER_CHARS = 2000;

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim().slice(0, MAX_ENTRY);
    if (trimmed) seen.add(trimmed);
    if (seen.size >= MAX_LIST) break;
  }
  return [...seen];
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? Math.trunc(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function optionalText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** The answer bank is deliberately free-form — a new ATS question should not
 *  need a migration — so validation is only about shape and size. */
function cleanAnswers(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const answers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "string") continue;
    const name = key.trim().slice(0, 80);
    if (!name) continue;
    answers[name] = entry.trim().slice(0, MAX_ANSWER_CHARS);
    if (Object.keys(answers).length >= MAX_ANSWERS) break;
  }
  return answers;
}

export async function GET() {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("job_hunt_profiles")
      .select(PROFILE_COLUMNS)
      .eq("user_id", identity.userId)
      .maybeSingle();
    if (error) return NextResponse.json({ error: "Profile could not be read." }, { status: 502 });
    return NextResponse.json({
      profile: data ? toProfile(data as unknown as Record<string, unknown>) : null,
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Profile could not be read." }, { status: 502 });
  }
}

/**
 * PUT /api/personal/job-hunt/profile — upsert the caller's configuration.
 *
 * `auto_apply` is the one field with real-world consequences: turning it on is
 * what lets the pipeline submit without asking again, so the flip is audited.
 */
export async function PUT(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    await requireJobHuntAccess(identity);
    const body = (await request.json()) as Record<string, unknown>;
    const supabase = await createClient();

    const { data: existing } = await supabase
      .from("job_hunt_profiles")
      .select("id,auto_apply")
      .eq("user_id", identity.userId)
      .maybeSingle();

    const criteriaInput = (body.criteria ?? {}) as Record<string, unknown>;
    const remote = criteriaInput.remote;
    const autoApply = body.autoApply === true;
    const values = {
      answer_bank: cleanAnswers(body.answerBank),
      auto_apply: autoApply,
      base_resume_markdown: optionalText(body.baseResumeMarkdown, 200000),
      contact_email: optionalText(body.contactEmail, 320),
      contact_phone: optionalText(body.contactPhone, 60),
      cover_letter_notes: optionalText(body.coverLetterNotes, 8000),
      criteria: {
        exclude_companies: cleanList(criteriaInput.excludeCompanies),
        keywords: cleanList(criteriaInput.keywords),
        locations: cleanList(criteriaInput.locations),
        min_base_comp:
          typeof criteriaInput.minBaseComp === "number" && Number.isFinite(criteriaInput.minBaseComp)
            ? Math.max(0, Math.trunc(criteriaInput.minBaseComp))
            : null,
        remote: remote === "remote" || remote === "onsite" ? remote : "any",
        seniority: cleanList(criteriaInput.seniority),
        titles: cleanList(criteriaInput.titles),
      },
      daily_cap: clampInt(body.dailyCap, 0, 50, 10),
      follow_up_after_days: clampInt(body.followUpAfterDays, 1, 60, 7),
      full_name: optionalText(body.fullName, 200),
      max_follow_ups: clampInt(body.maxFollowUps, 0, 5, 2),
      score_threshold: clampInt(body.scoreThreshold, 0, 100, 70),
    };

    const result = existing
      ? await supabase
          .from("job_hunt_profiles")
          .update(values)
          .eq("id", existing.id)
          .select(PROFILE_COLUMNS)
          .single()
      : await supabase
          .from("job_hunt_profiles")
          .insert({
            ...values,
            organization_id: identity.organizationId,
            user_id: identity.userId,
          })
          .select(PROFILE_COLUMNS)
          .single();

    if (result.error || !result.data) {
      // The insert trigger raises when the personal runtime is not ready yet,
      // which is a setup state rather than a server fault.
      const message = result.error?.message ?? "Profile could not be saved.";
      const notReady = message.includes("Personal Saad is not ready");
      return NextResponse.json(
        { error: notReady ? "Set up My Saad first — Job Hunt runs inside your personal runtime." : message },
        { status: notReady ? 409 : 502 },
      );
    }

    const saved = toProfile(result.data as unknown as Record<string, unknown>);

    if (!existing || existing.auto_apply !== autoApply) {
      void recordAuditEvent({
        actorId: identity.userId,
        actorType: "user",
        eventType: autoApply ? "job_hunt.auto_apply_enabled" : "job_hunt.auto_apply_disabled",
        metadata: { daily_cap: values.daily_cap, score_threshold: values.score_threshold },
        objectId: saved.id,
        objectType: "job_hunt_profile",
        organizationId: identity.organizationId,
        subjectUserId: identity.userId,
      });
    }

    await narrowJobHuntBrowserPolicy(supabase, identity.userId);

    return NextResponse.json({ profile: saved });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Profile could not be saved." }, { status: 502 });
  }
}

/**
 * Keep the Job Hunt agent's browser policy scoped to the ATS hosts.
 *
 * Registering a browser-enabled agent gives it a wildcard allowlist, which is
 * the product's default posture. Job Hunt is the one agent that submits things
 * in the owner's name without asking each time, so its reach is narrowed to
 * the sites it actually needs. The owner is the right principal for this write
 * — RLS on agent_browser_policies only lets an installation's owner update it,
 * which is exactly who is here.
 *
 * Best effort: a runtime with no Job Hunt agent yet is the normal state before
 * ensure-job-hunt.py has run, not an error worth failing a save over.
 */
async function narrowJobHuntBrowserPolicy(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
) {
  try {
    const { data } = await supabase
      .from("agent_installations")
      .select("id,agent_definitions!inner(slug)")
      .eq("owner_user_id", userId)
      .like("agent_definitions.slug", "job-hunt%")
      .limit(1)
      .maybeSingle();
    if (!data?.id) return;
    await supabase
      .from("agent_browser_policies")
      .update({ allowed_domains: ATS_BROWSER_DOMAINS, enabled: true, maximum_action_level: 3 })
      .eq("installation_id", data.id);
  } catch {
    // The profile is saved either way; the policy is reconciled on the next save.
  }
}
