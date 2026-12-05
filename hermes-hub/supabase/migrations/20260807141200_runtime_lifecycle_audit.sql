-- Runtime lifecycle hooks → the owner-visible activity ledger.
--
-- The worker is the only component that knows the moment a personal runtime
-- is provisioned, fails provisioning, or is retired — but audit_events is
-- system-authored (20260806171114) and the worker authenticates as a normal
-- user, not service_role (20260807055018 covers server routes only). This
-- definer RPC is the worker's narrow doorway: fixed actor_type, whitelisted
-- event kinds, runtime-derived subject/org — nothing free-form but metadata,
-- which is size-capped.
--
-- Guard note: `runtime_worker_serves_runtime` alone would drop exactly the
-- interesting events (a provisioning FAILURE may precede the assignment; a
-- retirement may have just removed it), so the check widens to "this caller
-- is an active worker for some runtime in the same organization".

create or replace function public.record_runtime_lifecycle_event(
  target_runtime_id uuid,
  target_event_type text,
  target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  target_owner_id uuid;
begin
  if target_event_type not in (
    'runtime.provisioned', 'runtime.provision_failed', 'runtime.retired',
    'runtime.config_applied'
  ) then
    raise check_violation using message = 'Unknown lifecycle event.';
  end if;
  if target_metadata is null or jsonb_typeof(target_metadata) <> 'object'
    or octet_length(target_metadata::text) > 2000 then
    raise check_violation using message = 'Invalid lifecycle metadata.';
  end if;

  select instance.organization_id, instance.user_id
    into target_organization_id, target_owner_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  if not exists (
    select 1
    from public.runtime_worker_assignments as assignment
    join public.runtime_instances as served
      on served.id = assignment.runtime_id
    where assignment.worker_user_id = (select auth.uid())
      and assignment.status <> 'disabled'
      and served.organization_id = target_organization_id
  ) then
    raise insufficient_privilege using message = 'Not a worker for this organization.';
  end if;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    target_organization_id, target_owner_id, 'system',
    (select auth.uid())::text,
    target_event_type, 'runtime', target_runtime_id::text, target_metadata
  );
end;
$$;

revoke all on function public.record_runtime_lifecycle_event(uuid, text, jsonb) from public, anon;
grant execute on function public.record_runtime_lifecycle_event(uuid, text, jsonb) to authenticated;
