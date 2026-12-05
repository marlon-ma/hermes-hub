import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createRuntimeRoutine, getRuntimeRoutines, removeRuntimeRoutine, RoutineAccessError, runRuntimeRoutine, setRuntimeRoutineDescription, setRuntimeRoutineEnabled } from "@/lib/hermes/runtime-routines";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";

function failure(error: unknown) {
  if (error instanceof DashboardAuthError || error instanceof RoutineAccessError) return NextResponse.json({ error: error.message }, { status: error.status });
  return NextResponse.json({ error: "Schedules could not be loaded or updated. Please retry." }, { status: 502 });
}

export async function GET() {
  try { return NextResponse.json(await getRuntimeRoutines(await requireDashboardIdentity()), { headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return failure(error); }
}

export async function PATCH(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    if (!rateLimit(`routine:${identity.userId}`, { limit: 20, windowSeconds: 60 })) return NextResponse.json({ error: "Too many schedule changes. Try again shortly." }, { status: 429 });
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || Array.isArray(body) || Object.keys(body).some((key) => !["runtimeId", "installationId", "routineId", "enabled", "description"].includes(key)) || typeof body.runtimeId !== "string" || (body.installationId !== undefined && typeof body.installationId !== "string") || typeof body.routineId !== "string") {
      return NextResponse.json({ error: "Provide a runtime, schedule, and either an enabled state or a description." }, { status: 400 });
    }
    let routine;
    if (typeof body.description === "string" && [...body.description].length <= 600 && !("enabled" in body)) {
      routine = await setRuntimeRoutineDescription(identity, { runtimeId: body.runtimeId, ...(typeof body.installationId === "string" ? { installationId: body.installationId } : {}), routineId: body.routineId, description: body.description });
    } else if (typeof body.enabled === "boolean" && !("description" in body)) {
      routine = await setRuntimeRoutineEnabled(identity, { runtimeId: body.runtimeId, ...(typeof body.installationId === "string" ? { installationId: body.installationId } : {}), routineId: body.routineId, enabled: body.enabled });
    } else {
      return NextResponse.json({ error: "Provide either an enabled state or a description of at most 600 characters." }, { status: 400 });
    }
    return NextResponse.json({ routine }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return failure(error); }
}

/** POST { runtimeId, routineId, op: "run" | "remove" } — trigger a schedule
 *  on the scheduler's next tick, or delete it. */
export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    if (!rateLimit(`routine:${identity.userId}`, { limit: 20, windowSeconds: 60 })) return NextResponse.json({ error: "Too many schedule changes. Try again shortly." }, { status: 429 });
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (body && !Array.isArray(body) && body.op === "add") {
      if (Object.keys(body).some((key) => !["runtimeId", "installationId", "op", "name", "schedule", "prompt", "deliver"].includes(key))
        || typeof body.runtimeId !== "string" || (body.installationId !== undefined && typeof body.installationId !== "string")
        || typeof body.name !== "string" || typeof body.schedule !== "string" || typeof body.prompt !== "string"
        || (body.deliver !== undefined && typeof body.deliver !== "string")) return NextResponse.json({ error: "Provide an Agent, name, schedule, and task instructions." }, { status: 400 });
      const routine = await createRuntimeRoutine(identity, { runtimeId: body.runtimeId, ...(typeof body.installationId === "string" ? { installationId: body.installationId } : {}), name: body.name, schedule: body.schedule, prompt: body.prompt, ...(typeof body.deliver === "string" ? { deliver: body.deliver } : {}) });
      return NextResponse.json({ routine, created: true }, { status: 201, headers: { "Cache-Control": "no-store" } });
    }
    if (!body || Object.keys(body).some((key) => !["runtimeId", "installationId", "routineId", "op"].includes(key)) || typeof body.runtimeId !== "string" || (body.installationId !== undefined && typeof body.installationId !== "string") || typeof body.routineId !== "string" || (body.op !== "run" && body.op !== "remove")) {
      return NextResponse.json({ error: "Provide a runtime, schedule, and an action (run or remove)." }, { status: 400 });
    }
    if (body.op === "run") {
      const routine = await runRuntimeRoutine(identity, { runtimeId: body.runtimeId, ...(typeof body.installationId === "string" ? { installationId: body.installationId } : {}), routineId: body.routineId });
      return NextResponse.json({ routine, triggered: true }, { headers: { "Cache-Control": "no-store" } });
    }
    await removeRuntimeRoutine(identity, { runtimeId: body.runtimeId, ...(typeof body.installationId === "string" ? { installationId: body.installationId } : {}), routineId: body.routineId });
    return NextResponse.json({ removed: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return failure(error); }
}
