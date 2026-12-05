import { NextResponse } from "next/server";
import { mintPeerToken } from "@/lib/hermes/a2a";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { crossOriginBlocked } from "@/lib/hermes/rate-limit";
import { createClient } from "@/lib/supabase/server";

const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PEER_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

type TokenRow = {
  id: string;
  peer_name: string;
  token_prefix: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
};

function failure(error: unknown) {
  if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
  return NextResponse.json({ error: "A2A access is not available right now." }, { status: 502 });
}

/** GET — the peers this Agent accepts over A2A (never the tokens themselves). */
export async function GET(_request: Request, context: { params: Promise<{ agentId: string }> }) {
  try {
    const { agentId } = await context.params;
    if (!AGENT_ID.test(agentId)) return NextResponse.json({ error: "Invalid agent id." }, { status: 400 });
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const { data } = await supabase
      .from("a2a_peer_tokens")
      .select("id,peer_name,token_prefix,created_at,expires_at,revoked_at,last_used_at")
      .eq("agent_definition_id", agentId)
      .eq("owner_user_id", identity.userId)
      .order("created_at", { ascending: false });
    return NextResponse.json({ tokens: (data ?? []) as TokenRow[] });
  } catch (error) {
    return failure(error);
  }
}

/** POST { peerName, expiresInDays? } — mint a token; the plaintext is returned once. */
export async function POST(request: Request, context: { params: Promise<{ agentId: string }> }) {
  try {
    if (crossOriginBlocked(request)) return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    const { agentId } = await context.params;
    if (!AGENT_ID.test(agentId)) return NextResponse.json({ error: "Invalid agent id." }, { status: 400 });
    const body = await request.json().catch(() => null) as { peerName?: unknown; expiresInDays?: unknown } | null;
    const peerName = typeof body?.peerName === "string" ? body.peerName.trim().toLowerCase() : "";
    if (!PEER_NAME.test(peerName)) {
      return NextResponse.json({ error: "Name the peer with letters, digits, dots, dashes or underscores (1–63 characters)." }, { status: 400 });
    }
    const days = typeof body?.expiresInDays === "number" && Number.isFinite(body.expiresInDays) ? Math.min(Math.max(Math.round(body.expiresInDays), 1), 365) : null;
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const { data: installation } = await supabase
      .from("agent_installations")
      .select("id,runtime_id,profile,status")
      .eq("agent_definition_id", agentId)
      .eq("organization_id", identity.organizationId)
      .eq("owner_user_id", identity.userId)
      .maybeSingle();
    if (!installation || installation.status === "archived") {
      return NextResponse.json({ error: "That agent is not yours to expose." }, { status: 404 });
    }
    const minted = mintPeerToken();
    const { data, error } = await supabase
      .from("a2a_peer_tokens")
      .insert({
        organization_id: identity.organizationId,
        owner_user_id: identity.userId,
        agent_definition_id: agentId,
        peer_name: peerName,
        token_hash: minted.hash,
        token_prefix: minted.prefix,
        expires_at: days ? new Date(Date.now() + days * 86_400_000).toISOString() : null,
      })
      .select("id,peer_name,token_prefix,created_at,expires_at,revoked_at,last_used_at")
      .single();
    if (error || !data) return NextResponse.json({ error: "The token could not be saved." }, { status: 502 });
    return NextResponse.json({ token: minted.token, row: data as TokenRow, runtimeId: installation.runtime_id, profile: installation.profile }, { status: 201 });
  } catch (error) {
    return failure(error);
  }
}

/** DELETE { id } — revoke. */
export async function DELETE(request: Request, context: { params: Promise<{ agentId: string }> }) {
  try {
    if (crossOriginBlocked(request)) return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    const { agentId } = await context.params;
    if (!AGENT_ID.test(agentId)) return NextResponse.json({ error: "Invalid agent id." }, { status: 400 });
    const body = await request.json().catch(() => null) as { id?: unknown } | null;
    const id = typeof body?.id === "string" ? body.id : "";
    if (!AGENT_ID.test(id)) return NextResponse.json({ error: "Invalid token id." }, { status: 400 });
    const identity = await requireDashboardIdentity();
    const supabase = await createClient();
    const { error } = await supabase
      .from("a2a_peer_tokens")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", id)
      .eq("agent_definition_id", agentId)
      .eq("owner_user_id", identity.userId)
      .is("revoked_at", null);
    if (error) return NextResponse.json({ error: "The token could not be revoked." }, { status: 502 });
    return NextResponse.json({ revoked: true });
  } catch (error) {
    return failure(error);
  }
}
