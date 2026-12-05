import { NextResponse } from "next/server";
import { requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import {
  createPersonalSlackHomeChannel,
  PersonalSlackError,
} from "@/lib/hermes/personal-slack";

export const runtime = "nodejs";

/**
 * Create (or return the existing) private Saad channel for the caller.
 *
 * The channel is normally created in the Slack OAuth callback; this route
 * backfills users who connected before the feature shipped (and is what the
 * Connections card's "Create private channel" button calls).
 */
export async function POST() {
  try {
    const identity = await requireDashboardIdentity();
    const result = await createPersonalSlackHomeChannel(identity, "");
    if (!result) {
      return NextResponse.json(
        { error: "Could not create your private channel. Check that the Slack app has the groups:write scope, then try again." },
        { status: 502 },
      );
    }
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof PersonalSlackError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { error: "Could not create your private channel right now." },
      { status: 502 },
    );
  }
}
