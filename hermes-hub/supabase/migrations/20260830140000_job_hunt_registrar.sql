-- Let the Runtime Worker request browser sessions on the runtimes it serves.
--
-- Browser session and action RPCs authorize through
-- `private.registrar_serves_runtime`, which today lists only the shared Agent
-- Registry account — the sidecar that runs *inside* each container. Job Hunt's
-- apply stage runs on the worker host instead (it holds the Supabase
-- credentials and the ATS discovery results), so the worker needs the same
-- registrar standing for the runtimes it already serves.
--
-- This is not new authority in any practical sense: the worker already runs
-- `docker exec` inside these containers. What it buys is that the browser work
-- stays inside the existing policy checks — the domain allowlist, the action
-- level ceiling, the session expiry — instead of routing around them.
--
-- Idempotent and self-healing: the worker calls it before each apply stage
-- rather than relying on a backfill.

create or replace function private.grant_runtime_worker_registrar(target_runtime_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_org uuid;
begin
  if not private.is_hermes_runtime_bridge() then
    raise insufficient_privilege
      using message = 'Only the Hermes runtime bridge may register itself.';
  end if;
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege
      using message = 'This worker does not serve that runtime.';
  end if;

  select organization_id into target_org
  from public.runtime_instances
  where id = target_runtime_id and status = 'ready' and workspace_mode = 'personal';
  if target_org is null then
    return;
  end if;

  insert into public.runtime_agent_registrars (user_id, runtime_id, organization_id, label)
  values (
    (select auth.uid()), target_runtime_id, target_org,
    'runtime worker ' || left(target_runtime_id::text, 8)
  )
  on conflict (user_id, runtime_id) do nothing;
end;
$$;

revoke all on function private.grant_runtime_worker_registrar(uuid) from public, anon;
grant execute on function private.grant_runtime_worker_registrar(uuid) to authenticated;

-- PostgREST only exposes public-schema functions; the authorization check
-- stays in the private one.
create or replace function public.grant_runtime_worker_registrar(target_runtime_id uuid)
returns void
language sql
security invoker
set search_path = ''
as $$
  select private.grant_runtime_worker_registrar(target_runtime_id);
$$;

revoke all on function public.grant_runtime_worker_registrar(uuid) from public, anon;
grant execute on function public.grant_runtime_worker_registrar(uuid) to authenticated;
