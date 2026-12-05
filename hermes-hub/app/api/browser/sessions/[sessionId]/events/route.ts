import { NextResponse } from 'next/server';
import { DashboardAuthError, requireDashboardIdentity } from '@/lib/hermes/dashboard-identity';
import { eventHistoryPage, parseEventHistoryQuery } from '@/lib/hermes/browser-event-history';
import { createClient } from '@/lib/supabase/server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const identity = await requireDashboardIdentity();
    const { sessionId } = await params;
    if (!UUID.test(sessionId)) return NextResponse.json({ error: 'Invalid browser session.' }, { status: 400 });
    let query;
    try { query = parseEventHistoryQuery(new URL(request.url)); }
    catch { return NextResponse.json({ error: 'Invalid browser event cursor.' }, { status: 400 }); }
    const supabase = await createClient();
    const { data: session, error: sessionError } = await supabase.from('browser_sessions')
      .select('id').eq('id', sessionId).eq('owner_user_id', identity.userId)
      .eq('organization_id', identity.organizationId).maybeSingle();
    if (sessionError || !session) return NextResponse.json({ error: 'Browser session not found.' }, { status: 404 });
    const { data: contract, error: contractError } = await supabase.rpc('browser_control_event_contract');
    if (contractError || contract !== 'owner-control-events-v1') {
      return NextResponse.json({ error: 'Atomic browser event history is not deployed.' }, { status: 503 });
    }
    const { data, error } = await supabase.from('browser_session_events')
      .select('id,event_type,created_at,metadata').eq('browser_session_id', sessionId)
      .eq('owner_user_id', identity.userId).eq('organization_id', identity.organizationId)
      .gt('id', query.after).order('id', { ascending: !query.latest }).limit(query.latest ? 1 : 201);
    if (error) return NextResponse.json({ error: 'Browser event history unavailable.' }, { status: 502 });
    return NextResponse.json({ ...eventHistoryPage(data ?? [], query), contract }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof DashboardAuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    return NextResponse.json({ error: 'Browser event history unavailable.' }, { status: 502 });
  }
}
