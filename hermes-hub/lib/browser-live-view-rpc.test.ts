import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { browserViewAccessAllowed, browserViewCanControl } from "./browser-live-view.ts";

test("restricted service role authorizes only an active owner's live Steel view", {
  skip: !process.env.BROWSER_CONTRACT_PGHOST,
}, () => {
  const host = process.env.BROWSER_CONTRACT_PGHOST!;
  assert.ok(["/tmp", "127.0.0.1", "localhost"].includes(host));
  const db = `hermes_browser_view_${randomBytes(6).toString("hex")}`;
  const env = { ...process.env, PGHOST: host };
  const sql = (input: string) => execFileSync("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db], {
    input, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  const owner = "11111111-1111-4111-8111-111111111111";
  const org = "22222222-2222-4222-8222-222222222222";
  const session = "33333333-3333-4333-8333-333333333333";
  const provider = "44444444-4444-4444-8444-444444444444";
  const other = "55555555-5555-4555-8555-555555555555";
  execFileSync("createdb", [db], { env, stdio: "pipe" });
  try {
    sql(`CREATE TABLE public.browser_sessions (
      id uuid PRIMARY KEY, owner_user_id uuid, organization_id uuid,
      provider text, provider_session_id text, status text, desired_state text, expires_at timestamptz
    );
    CREATE TABLE public.memberships(user_id uuid, organization_id uuid, status text);
    ALTER TABLE public.browser_sessions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.browser_sessions, public.memberships FROM PUBLIC, anon, authenticated, service_role;
    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    INSERT INTO public.browser_sessions VALUES ('${session}','${owner}','${org}','steel','${provider}','running','running',now()+interval '10 minutes');
    INSERT INTO public.memberships VALUES ('${owner}','${org}','active');`);
    // The original route's direct admin SELECT fails under the real restricted
    // role, even though an active owner/session/membership exists.
    for (const table of ["browser_sessions", "memberships"]) {
      assert.throws(() => sql(`SET ROLE service_role; SELECT * FROM public.${table};`), /permission denied/);
    }
    sql(readFileSync(new URL("../supabase/migrations/20260909002000_browser_live_view_authorization.sql", import.meta.url), "utf8"));
    const rpc = (sid = session, uid = owner, organization = org) =>
      `public.authorize_browser_live_view('${sid}','${uid}','${organization}')`;
    const count = (sid = session, uid = owner, organization = org) =>
      sql(`SET ROLE service_role; SELECT count(*) FROM ${rpc(sid, uid, organization)};`);
    assert.equal(count(), "1");
    assert.equal(count(other), "0");
    assert.equal(count(session, other), "0");
    assert.equal(count(session, owner, other), "0");
    for (const role of ["anon", "authenticated"]) {
      assert.throws(() => sql(`SET ROLE ${role}; SELECT * FROM ${rpc()};`), /permission denied/);
    }
    assert.equal(sql(`SELECT bool_or(has_any_column_privilege('service_role', t, 'SELECT'))
      FROM unnest(ARRAY['public.browser_sessions','public.memberships']) AS t;`), "f");
    assert.equal(sql(`SELECT prosecdef AND proconfig = ARRAY['search_path=""']
      FROM pg_proc WHERE oid='public.authorize_browser_live_view(uuid,uuid,uuid)'::regprocedure;`), "t");
    for (const status of ["running", "paused", "takeover"]) {
      for (const desired of ["running", "paused", "takeover", "cancelled"]) {
        sql(`UPDATE public.browser_sessions SET status='${status}',desired_state='${desired}';`);
        const row = JSON.parse(sql(`SET ROLE service_role; SELECT row_to_json(v) FROM ${rpc()} v;`));
        assert.equal(browserViewAccessAllowed(row, { userId: owner, organizationId: org }), true);
        assert.equal(browserViewCanControl(row), status === "takeover" && desired === "takeover");
      }
    }
    for (const status of ["queued", "starting", "completed", "cancelled", "failed"]) {
      sql(`UPDATE public.browser_sessions SET status='${status}';`);
      assert.equal(count(), "0");
    }
    sql("UPDATE public.browser_sessions SET status='running',desired_state='running',expires_at=now()-interval '1 second';");
    assert.equal(count(), "0");
    sql("UPDATE public.browser_sessions SET expires_at=now()+interval '10 minutes',provider='agent_browser';");
    assert.equal(count(), "0");
    sql("UPDATE public.browser_sessions SET provider='steel',provider_session_id='not-a-session-id';");
    assert.equal(count(), "0");
    sql(`UPDATE public.browser_sessions SET provider_session_id='${provider}'; UPDATE public.memberships SET status='inactive';`);
    assert.equal(count(), "0");
    sql("DELETE FROM public.memberships;");
    assert.equal(count(), "0");
    sql(`INSERT INTO public.memberships VALUES ('${owner}','${org}','active'),('${owner}','${org}','active');`);
    assert.equal(count(), "1", "duplicate active membership must not multiply the authorized row");
    // The function does not depend on its caller's search_path.
    assert.equal(sql(`SET ROLE service_role; SET search_path=pg_temp; SELECT count(*) FROM ${rpc()};`), "1");
  } finally {
    execFileSync("dropdb", [db], { env, stdio: "pipe" });
  }
});
