"""Exercise the pursue migration in a disposable local PostgreSQL cluster.

Uses a minimal contract schema, not a replacement for a full Supabase upgrade.
Requires initdb, pg_ctl and psql on PATH. No production connection is used.
"""
from pathlib import Path
import subprocess
import tempfile

SCHEMA = '''
create schema private;
create table public.agent_installations(id uuid primary key, organization_id uuid);
create table public.agent_browser_policies(id uuid, installation_id uuid, enabled boolean, maximum_action_level smallint, allowed_domains text[]);
create table public.browser_sessions(id uuid primary key, installation_id uuid, organization_id uuid, owner_user_id uuid, status text, desired_state text, expires_at timestamptz, action_level smallint, provider text, requested_domain text);
create table public.browser_actions(id uuid default gen_random_uuid(), organization_id uuid, browser_session_id uuid, owner_user_id uuid, installation_id uuid, action text constraint browser_actions_action_check check(action in ('observe')), args jsonb, provider text);
create table public.browser_session_events(organization_id uuid, browser_session_id uuid, owner_user_id uuid, event_type text, domain text, summary text);
create function private.resolve_runtime_installation(uuid,text,text) returns public.agent_installations language sql as $$select * from public.agent_installations where id=$3::uuid$$;
create function private.browser_domain_allowed(text,text[]) returns boolean language sql as $$select $1=any($2) or '*'=any($2)$$;
insert into public.agent_installations values('11111111-1111-4111-8111-111111111111',gen_random_uuid());
insert into public.agent_browser_policies values(gen_random_uuid(),'11111111-1111-4111-8111-111111111111',true,2,array['example.com']);
insert into public.browser_sessions values('22222222-2222-4222-8222-222222222222','11111111-1111-4111-8111-111111111111',gen_random_uuid(),gen_random_uuid(),'running','running',now()+interval '1 hour',2,'steel','example.com');
'''
CHECKS = '''
do $$
declare args jsonb; denied boolean; action_id uuid;
begin
  action_id := private.request_browser_action(null,null,'11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','pursue','{"goal":"test","max_steps":15}');
  if not exists(select 1 from public.browser_actions where id=action_id and action='pursue') then raise exception 'valid run not queued'; end if;
  foreach args in array array['{}'::jsonb,'{"goal":"x","max_steps":0}','{"goal":"x","max_steps":41}','{"goal":"x","max_steps":true}','{"goal":"x","max_steps":null}','{"goal":"x","max_steps":1.5}','{"goal":"x","other":1}'] loop
    denied := false;
    begin perform private.request_browser_action(null,null,'11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','pursue',args);
    exception when check_violation then denied := true; end;
    if not denied then raise exception 'invalid args accepted: %', args; end if;
  end loop;
  update public.browser_sessions set action_level=1;
  denied := false;
  begin perform private.request_browser_action(null,null,'11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','pursue','{"goal":"x"}');
  exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'level 1 accepted'; end if;
  update public.browser_sessions set action_level=2;
  update public.agent_browser_policies set enabled=false;
  denied := false;
  begin perform private.request_browser_action(null,null,'11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','pursue','{"goal":"x"}');
  exception when insufficient_privilege then denied := true; end;
  if not denied then raise exception 'disabled policy accepted'; end if;
end $$;
'''

def main():
    with tempfile.TemporaryDirectory(prefix='jev-pg-') as d:
        data = str(Path(d)/'data')
        subprocess.run(['initdb','-D',data,'--auth=trust','--no-locale'],check=True,capture_output=True)
        subprocess.run(['pg_ctl','-D',data,'-l',str(Path(d)/'postgres.log'),'-o',f"-k {d} -c listen_addresses=''",'-w','start'],check=True,capture_output=True)
        try:
            migration=Path(__file__).resolve().parents[2]/'supabase/migrations/20260919001000_browser_pursue.sql'
            result=subprocess.run(['psql','-h',d,'-d','postgres','-v','ON_ERROR_STOP=1'],input=SCHEMA+migration.read_text()+CHECKS,text=True,capture_output=True)
            if result.returncode: raise RuntimeError(result.stderr)
            print('PostgreSQL contract: valid queue, seven invalid args, level denial and disabled policy passed.')
        finally:
            subprocess.run(['pg_ctl','-D',data,'-m','immediate','-w','stop'],check=True,capture_output=True)

if __name__=='__main__': main()
