import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getRuntimeRoutineOutput, RoutineAccessError } from "@/lib/hermes/runtime-routines";
import { RoutineOutputError } from "@/lib/hermes/routine-output";
import { rateLimit } from "@/lib/hermes/rate-limit";

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (!rateLimit(`routine-output:${identity.userId}`, { limit: 90, windowSeconds: 60 })) return NextResponse.json({ error: "Too many output requests. Try again shortly." }, { status: 429, headers: { "Cache-Control": "private, no-store" } });
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some((key) => !["runtimeId", "installationId", "routineId", "runId"].includes(key)) || [...params.keys()].some((key) => params.getAll(key).length !== 1)) return NextResponse.json({ error: "Invalid routine output request." }, { status: 400, headers: { "Cache-Control": "private, no-store" } });
    const result = await getRuntimeRoutineOutput(identity, { runtimeId: params.get("runtimeId") ?? "", ...(params.has("installationId") ? { installationId: params.get("installationId") ?? "" } : {}), routineId: params.get("routineId") ?? "", ...(params.has("runId") ? { runId: params.get("runId") ?? "" } : {}) });
    return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof RoutineAccessError || error instanceof RoutineOutputError) return NextResponse.json({ error: error.message }, { status: error.status, headers: { "Cache-Control": "private, no-store" } });
    return NextResponse.json({ error: "Scheduled output could not be loaded. Please retry." }, { status: 502, headers: { "Cache-Control": "private, no-store" } });
  }
}
