import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const migration = fileURLToPath(new URL('../supabase/migrations/20260909000500_browser_observation_actions.sql', import.meta.url));

test('observation actions ship in a new versioned migration', () => {
  assert.ok(existsSync(migration), 'The observation/action migration is missing');
});

// Explicit opt-in. Creates and drops ONLY its own fresh local test database.
// Run with BROWSER_CONTRACT_PGHOST=/tmp node --test lib/browser-action-contract.test.ts
test('Postgres enforces observation/form action levels, arguments and takeover intent', { skip: !process.env.BROWSER_CONTRACT_PGHOST }, () => {
  const host = process.env.BROWSER_CONTRACT_PGHOST!;
  assert.ok(host === '/tmp' || host === '127.0.0.1' || host === 'localhost', 'Use a local test Postgres');
  const db = `hermes_browser_contract_${randomBytes(6).toString('hex')}`;
  const env = { ...process.env, PGHOST: host };
  const sql = (input: string) => execFileSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-d', db], { input, env, encoding:'utf8', stdio:['pipe','pipe','pipe'] });
  execFileSync('createdb', [db], { env, stdio:'pipe' });
  try {
    sql(`
      CREATE SCHEMA private;
      CREATE TABLE public.agent_installations(id uuid PRIMARY KEY);
      CREATE TABLE public.agent_browser_policies(id uuid PRIMARY KEY, installation_id uuid, enabled boolean, allowed_domains text[], maximum_action_level smallint);
      CREATE TABLE public.browser_sessions(id uuid PRIMARY KEY, installation_id uuid, organization_id uuid, owner_user_id uuid, status text, desired_state text, expires_at timestamptz, action_level smallint, provider text, requested_domain text);
      CREATE TABLE public.browser_actions(id uuid DEFAULT gen_random_uuid() PRIMARY KEY, organization_id uuid,browser_session_id uuid,owner_user_id uuid,installation_id uuid,action text CONSTRAINT browser_actions_action_check CHECK (action IN ('navigate','click','type','screenshot','extract','scroll','wait','upload')),args jsonb,provider text);
      CREATE TABLE public.browser_session_events(organization_id uuid,browser_session_id uuid,owner_user_id uuid,event_type text,domain text,summary text);
      INSERT INTO agent_installations VALUES ('11111111-1111-4111-8111-111111111111');
      INSERT INTO agent_browser_policies VALUES ('22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111',true,ARRAY['example.com'],2);
      INSERT INTO browser_sessions VALUES ('33333333-3333-4333-8333-333333333333','11111111-1111-4111-8111-111111111111','44444444-4444-4444-8444-444444444444','55555555-5555-4555-8555-555555555555','running','running',now()+interval '1 hour',0,'steel','example.com');
      CREATE FUNCTION private.resolve_runtime_installation(uuid,text,text) RETURNS public.agent_installations LANGUAGE sql AS 'SELECT * FROM public.agent_installations WHERE id = $3::uuid';
      CREATE FUNCTION private.browser_domain_allowed(text,text[]) RETURNS boolean LANGUAGE sql AS 'SELECT $1 = ANY($2)';
    `);
    sql(readFileSync(migration, 'utf8'));
    const action = (name: string, args: object) => `private.request_browser_action('66666666-6666-4666-8666-666666666666',NULL,'11111111-1111-4111-8111-111111111111','33333333-3333-4333-8333-333333333333','${name}','${JSON.stringify(args)}'::jsonb)`;
    sql(`SELECT ${action('observe', {})};`);
    assert.throws(() => sql(`SELECT ${action('press_key', { selector:'input', key:'Enter' })};`), /approved for that action level/);
    assert.throws(() => sql(`SELECT ${action('select_option', { selector:'select', value:'2' })};`), /approved for that action level/);
    sql('UPDATE browser_sessions SET action_level=2;');
    sql(`SELECT ${action('select_option', { selector:'select', value:'2' })}; SELECT ${action('press_key', { ref:'c1', snapshot_id:'test-snapshot', key:'Tab' })};`);
    assert.throws(() => sql(`SELECT ${action('press_key', { selector:'input', key:'Control+L' })};`), /supported/);
    assert.throws(() => sql(`SELECT ${action('select_option', { selector:'select', value:'2', label:'Two' })};`), /exactly one/);
    assert.throws(() => sql(`SELECT ${action('click', { ref:'c1' })};`), /snapshot/);
    sql("UPDATE browser_sessions SET desired_state='takeover';");
    assert.throws(() => sql(`SELECT ${action('click', { selector:'button' })};`), /not running/);
    sql("UPDATE browser_sessions SET desired_state='running'; UPDATE agent_browser_policies SET maximum_action_level=1;");
    assert.throws(() => sql(`SELECT ${action('press_key', { selector:'input', key:'Enter' })};`), /maximum action level/);
  } finally {
    execFileSync('dropdb', [db], { env, stdio:'pipe' });
  }
});
