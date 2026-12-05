-- Agent registry audit trail
--
-- The registrar sidecar (runtime-worker/agent_registry_mcp.py) is the only
-- path that registers, updates, and retires Agents in the Hub. Every such
-- mutation should leave an audit_events row so an operator can answer "who
-- changed what" without trusting the runtime container (which is
-- credential-free by design).
--
-- audit_events deliberately has no INSERT grant for authenticated users (the
-- initial schema grants SELECT only). The SECURITY DEFINER function below is
-- the one scoped hole: it re-uses the same allowlist check as the registrar
-- RPCs (private.registrar_serves_runtime), so a registrar can only audit
-- mutations against the single runtime it is granted — never a row it could
-- not have caused.

create or replace function private.record_runtime_agent_audit_event(
  target_runtime_id uuid,
  target_event_type text,
  target_object_id text,
  target_metadata jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  runtime_row public.runtime_instances;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;

  if target_event_type not in ('agent.registered', 'agent.updated', 'agent.retired') then
    raise check_violation using message = 'Unsupported agent audit event type.';
  end if;
  if char_length(coalesce(target_object_id, '')) > 200 then
    raise check_violation using message = 'Audit object_id is too long.';
  end if;
  if coalesce(jsonb_typeof(target_metadata), 'null') <> 'object' then
    raise check_violation using message = 'Audit metadata must be a JSON object.';
  end if;
  if pg_column_size(target_metadata) > 8192 then
    raise check_violation using message = 'Audit metadata is too large.';
  end if;

  select * into runtime_row
  from public.runtime_instances
  where id = target_runtime_id;

  if runtime_row.id is null then
    raise object_not_in_prerequisite_state using message = 'Runtime not found.';
  end if;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    runtime_row.organization_id, runtime_row.user_id,
    'runtime_agent_registrar', (select auth.uid())::text,
    target_event_type, 'agent', target_object_id, target_metadata
  );
end;
$$;

create or replace function public.record_runtime_agent_audit_event(
  target_runtime_id uuid,
  target_event_type text,
  target_object_id text,
  target_metadata jsonb default '{}'::jsonb
)
returns void
language sql
security invoker
set search_path = ''
as $$
  select private.record_runtime_agent_audit_event(
    target_runtime_id, target_event_type, target_object_id, target_metadata
  );
$$;

revoke all on function private.record_runtime_agent_audit_event(uuid, text, text, jsonb) from public, anon;
grant execute on function private.record_runtime_agent_audit_event(uuid, text, text, jsonb) to authenticated;
revoke all on function public.record_runtime_agent_audit_event(uuid, text, text, jsonb) from public, anon;
grant execute on function public.record_runtime_agent_audit_event(uuid, text, text, jsonb) to authenticated;
