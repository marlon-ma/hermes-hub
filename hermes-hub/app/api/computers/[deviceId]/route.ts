import { NextResponse } from "next/server";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { createClient } from "@/lib/supabase/server";

export async function DELETE(_: Request, context: { params: Promise<{ deviceId: string }> }) {
  try {
    await requireDashboardIdentity();
    const { deviceId } = await context.params;
    const supabase = await createClient();
    const { error } = await supabase.rpc("revoke_computer_device", { target_device_id: deviceId });
    if (error) return NextResponse.json({ error: error.message }, { status: 403 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: "Computer could not be disconnected." }, { status: 502 });
  }
}
