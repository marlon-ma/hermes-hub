-- Automatically grant the shared Agent Registry registrar to every new
-- Personal runtime.
--
-- The runtime worker calls private.grant_personal_registrar(runtime_id)
-- right after provisioning marks the runtime ready. Without the grant the
-- sidecar starts (the provisioner now copies the registrar env file from an
-- existing runtime) but every agent registration fails with
-- "This registrar is not authorized for that runtime."
--
-- Authorization: only the Hermes runtime bridge service account may call it.
-- The check reads auth.users.raw_app_meta_data directly (not the JWT), so it
-- applies immediately and never depends on a token being re-issued.

create or replace function private.is_hermes_runtime_bridge()
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.users
    where id = auth.uid()
      and raw_app_meta_data ->> 'service' = 'hermes_runtime_bridge'
  );
$$;

create or replace function private.grant_personal_registrar(target_runtime_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  registrar_id uuid;
  target_org uuid;
  target_ready boolean;
begin
  if not private.is_hermes_runtime_bridge() then
    raise insufficient_privilege
      using message = 'Only the Hermes runtime bridge may grant registrars.';
  end if;

  select id into registrar_id
  from auth.users
  where email = 'agent-registry@example.com'
  limit 1;
  if registrar_id is null then
    -- Host has not been issued a registrar account yet; the sidecar will
    -- still start and report its own clear error on first registration.
    return;
  end if;

  select organization_id, (status = 'ready')
  into target_org, target_ready
  from public.runtime_instances
  where id = target_runtime_id;
  if target_org is null or not target_ready then
    return;
  end if;

  insert into public.runtime_agent_registrars (user_id, runtime_id, organization_id, label)
  values (registrar_id, target_runtime_id, target_org, 'personal ' || left(target_runtime_id::text, 8))
  on conflict (user_id, runtime_id) do nothing;
end;
$$;

grant execute on function private.grant_personal_registrar(uuid) to authenticated;
revoke all on function private.grant_personal_registrar(uuid) from public, anon;
revoke all on function private.is_hermes_runtime_bridge() from public, anon;

-- PostgREST only exposes functions on the public schema, so the runtime
-- worker calls this wrapper; the private function keeps the authorization
-- check.
create or replace function public.grant_personal_registrar(target_runtime_id uuid)
returns void
language sql
security invoker
set search_path = ''
as $$
  select private.grant_personal_registrar(target_runtime_id);
$$;

grant execute on function public.grant_personal_registrar(uuid) to authenticated;
revoke all on function public.grant_personal_registrar(uuid) from public, anon;
