-- Re-check the stored requester at execution time, never a caller-supplied user.
create function public.authorize_claimed_task_profiles(target_op_id uuid, target_profiles text[])
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  operation public.runtime_agent_task_ops%rowtype;
  previous_subject text;
  allowed boolean;
  spec jsonb;
  binding jsonb;
begin
  select * into operation from public.runtime_agent_task_ops where id = target_op_id;
  if not found or not private.runtime_worker_serves_runtime(operation.runtime_id)
    or operation.status <> 'running' or operation.claimed_by is distinct from auth.uid()
    or operation.lease_expires_at is null or operation.lease_expires_at <= now() then
    raise insufficient_privilege using message = 'This worker cannot authorize that operation.';
  end if;
  if target_profiles is null or cardinality(target_profiles) not between 1 and 20
    or exists(select 1 from unnest(target_profiles) p where p is null or p !~ '^[a-z0-9][a-z0-9_-]{0,63}$') then
    return false;
  end if;
  previous_subject := current_setting('request.jwt.claim.sub',true);
  -- Transaction-local, restored before returning. All existing share, account,
  -- installation and Job Hunt gates evaluate for the original requester.
  perform set_config('request.jwt.claim.sub',operation.requested_by::text,true);
  -- Swarm specifications retain exact installations as well as profiles.
  -- to_jsonb keeps this migration compatible before the additive swarm column.
  if operation.op = 'swarm' then
    spec := to_jsonb(operation)->'swarm_spec';
    if spec is null or jsonb_typeof(spec->'workers') is distinct from 'array' then
      raise insufficient_privilege using message = 'Swarm execution authorization is unavailable.';
    end if;
    for binding in select value from jsonb_array_elements((spec->'workers') || jsonb_build_array(
      jsonb_build_object('installation_id',spec->'verifier_installation_id','profile',spec->'verifier'),
      jsonb_build_object('installation_id',spec->'synthesizer_installation_id','profile',spec->'synthesizer'))) loop
      if not exists(select 1 from public.agent_installations installation
        join public.runtime_instances runtime on runtime.id=installation.runtime_id
        where installation.id=(binding->>'installation_id')::uuid
          and installation.runtime_id=operation.runtime_id and installation.status='active'
          and installation.profile=binding->>'profile' and installation.profile<>'default'
          and installation.organization_id=runtime.organization_id
          and (runtime.workspace_mode<>'personal' or installation.owner_user_id=runtime.user_id)
          and private.can_run_agent_definition(installation.agent_definition_id))
        or not coalesce((binding->>'profile')=any(target_profiles),false) then
        raise insufficient_privilege using message = 'The queued Agent installation is no longer active.';
      end if;
    end loop;
  end if;
  select bool_and(private.can_control_runtime_profile_routines(operation.runtime_id,p))
    into allowed from unnest(target_profiles) p;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  return coalesce(allowed,false);
exception when others then
  if previous_subject is not null then
    perform set_config('request.jwt.claim.sub',previous_subject,true);
  end if;
  raise;
end;
$$;
revoke all on function public.authorize_claimed_task_profiles(uuid,text[]) from public,anon;
grant execute on function public.authorize_claimed_task_profiles(uuid,text[]) to authenticated;

create function public.list_runtime_execution_profiles(target_runtime_id uuid)
returns table(profile text, status text) language plpgsql security definer set search_path = '' as $$
begin
  if not private.runtime_worker_serves_runtime(target_runtime_id) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  return query select distinct installation.profile,installation.status
  from public.agent_installations installation
  where installation.runtime_id = target_runtime_id and installation.status = 'active'
    and private.runtime_routine_profile_registered(target_runtime_id,installation.profile);
end;
$$;
revoke all on function public.list_runtime_execution_profiles(uuid) from public,anon;
grant execute on function public.list_runtime_execution_profiles(uuid) to authenticated;
