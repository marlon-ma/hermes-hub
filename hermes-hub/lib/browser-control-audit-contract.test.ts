import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Postgres preserves every owner control intent atomically', {skip: !process.env.BROWSER_CONTRACT_PGHOST}, () => {
  const host=process.env.BROWSER_CONTRACT_PGHOST!;
  assert.ok(['/tmp','127.0.0.1','localhost'].includes(host));
  const db=`hermes_browser_audit_${randomBytes(6).toString('hex')}`;
  const env={...process.env,PGHOST:host};
  const sql=(input:string)=>execFileSync('psql',['-X','-At','-v','ON_ERROR_STOP=1','-d',db],{input,env,encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
  const owner='11111111-1111-4111-8111-111111111111';
  const foreign='22222222-2222-4222-8222-222222222222';
  const session='33333333-3333-4333-8333-333333333333';
  execFileSync('createdb',[db],{env,stdio:'pipe'});
  try {
    sql(`CREATE SCHEMA private; CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
      CREATE TABLE browser_sessions(id uuid PRIMARY KEY, organization_id uuid, owner_user_id uuid, status text, desired_state text, updated_at timestamptz);
      CREATE TABLE browser_session_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, organization_id uuid, browser_session_id uuid, owner_user_id uuid,event_type text,summary text,metadata jsonb);
      INSERT INTO browser_sessions VALUES('${session}','${owner}','${owner}','live','running',now());`);
    sql(readFileSync(new URL('../supabase/migrations/20260908143000_browser_control_event_history.sql',import.meta.url),'utf8'));
    const control=(action:string,user=owner)=>`SET request.jwt.claim.sub='${user}'; SELECT private.control_browser_session('${session}','${action}');`;
    sql(`BEGIN; ${control('takeover')} ${control('resume')} COMMIT;`);
    assert.equal(sql(`SELECT string_agg(metadata->>'action',',' ORDER BY id) FROM browser_session_events;`),'takeover,resume');
    assert.equal(sql(`SELECT count(*) FROM browser_session_events WHERE event_type='requested' AND metadata->>'source'='owner_control_rpc' AND owner_user_id='${owner}';`),'2');
    assert.equal(sql(`SELECT desired_state FROM browser_sessions WHERE id='${session}';`),'running');
    assert.throws(()=>sql(control('takeover',foreign)),/Browser session is not available/);
    assert.equal(sql('SELECT count(*) FROM browser_session_events;'),'2');
    assert.throws(()=>sql(control('unsupported')),/Unsupported browser session action/);

    // A failed event write must roll back the state change in the same RPC.
    sql(`CREATE FUNCTION reject_fixture_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture event storage failure'; END $$;
      CREATE TRIGGER reject_fixture_event BEFORE INSERT ON browser_session_events FOR EACH ROW EXECUTE FUNCTION reject_fixture_event();`);
    assert.throws(()=>sql(control('takeover')),/fixture event storage failure/);
    assert.equal(sql(`SELECT desired_state FROM browser_sessions WHERE id='${session}';`),'running');
    assert.equal(sql('SELECT count(*) FROM browser_session_events;'),'2');
    sql('DROP TRIGGER reject_fixture_event ON browser_session_events;');
    sql(`UPDATE browser_sessions SET status='completed' WHERE id='${session}';`);
    assert.throws(()=>sql(control('resume')),/Browser session is not available/);
  } finally { execFileSync('dropdb',[db],{env,stdio:'pipe'}); }
});
