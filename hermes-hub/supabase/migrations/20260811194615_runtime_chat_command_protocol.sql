-- Durable metadata-only execution ledger for browser chat. Message bodies,
-- attachment bytes, tool results, and model output remain in the runtime.
-- This migration was not deployed before the protocol-v2 rewrite, so its
-- complete schema is defined once rather than patched by a follow-up file.

create table public.runtime_chat_commands (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  -- Snapshot identity, deliberately not an FK: deleting/reprovisioning a
  -- runtime must not erase idempotency evidence for work it already performed.
  runtime_id uuid not null,
  runtime_profile text check (
    runtime_profile is null or runtime_profile ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'
  ),
  command_id uuid not null,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  execution_mode text not null check (execution_mode in ('chat', 'goal')),
  target_scope_hash text not null check (target_scope_hash ~ '^[0-9a-f]{64}$'),
  session_hash text not null check (session_hash ~ '^[0-9a-f]{64}$'),
  payload_hash text not null check (payload_hash ~ '^[0-9a-f]{64}$'),
  runtime_run_id text check (
    runtime_run_id is null or runtime_run_id ~ '^[a-zA-Z0-9_-]{1,128}$'
  ),
  assistant_message_id text check (
    assistant_message_id is null or assistant_message_id ~ '^[a-zA-Z0-9_-]{1,128}$'
  ),
  state text not null default 'accepted' check (
    state in ('accepted', 'running', 'stopping', 'succeeded', 'failed', 'blocked', 'cancelled', 'uncertain', 'resolved')
  ),
  lease_expires_at timestamptz not null default (now() + interval '35 minutes'),
  started_at timestamptz,
  completed_at timestamptz,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint runtime_chat_commands_terminal_pointer_check check (
    (state in ('succeeded', 'blocked') and assistant_message_id is not null)
    or (state not in ('succeeded', 'blocked') and assistant_message_id is null)
  ),
  constraint runtime_chat_commands_review_state_check check (
    reviewed_at is null or state in ('succeeded', 'blocked')
  ),
  unique (user_id, command_id)
);

create unique index runtime_chat_commands_one_active_writer_idx
  on public.runtime_chat_commands (user_id, target_scope_hash, session_hash)
  where state in ('accepted', 'running', 'stopping');
create index runtime_chat_commands_session_history_idx
  on public.runtime_chat_commands (user_id, target_scope_hash, session_hash, created_at desc);
create index runtime_chat_commands_organization_idx
  on public.runtime_chat_commands (organization_id);
create index runtime_chat_commands_runtime_idx
  on public.runtime_chat_commands (runtime_id);

alter table public.runtime_chat_commands enable row level security;

create policy "owners view their chat command metadata"
on public.runtime_chat_commands
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

revoke all on public.runtime_chat_commands from public, anon, authenticated, service_role, supabase_auth_admin;
grant select (
  command_id, runtime_id, runtime_profile, workspace_mode, execution_mode,
  target_scope_hash, session_hash, state, runtime_run_id, assistant_message_id,
  lease_expires_at, started_at, completed_at, reviewed_at, created_at, updated_at
) on public.runtime_chat_commands to authenticated;

-- Every exposed RPC below is a SECURITY INVOKER wrapper. The service role
-- therefore needs schema usage in addition to EXECUTE on their private
-- SECURITY DEFINER implementations. Keep the helpers themselves outside the
-- Data API's exposed schema.
grant usage on schema private to service_role;

create or replace function private.claim_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid,
  target_runtime_id uuid,
  target_runtime_profile text,
  target_workspace_mode text,
  target_execution_mode text,
  target_scope_digest text,
  target_session_hash text,
  target_payload_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_organization_id uuid;
  existing public.runtime_chat_commands%rowtype;
begin
  if target_user_id is null then
    raise invalid_parameter_value using message = 'A target user is required.';
  end if;
  if target_workspace_mode not in ('company', 'personal')
     or target_execution_mode not in ('chat', 'goal')
     or (
       target_runtime_profile is not null
       and target_runtime_profile !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'
     )
     or target_scope_digest !~ '^[0-9a-f]{64}$'
     or target_session_hash !~ '^[0-9a-f]{64}$'
     or target_payload_hash !~ '^[0-9a-f]{64}$' then
    raise invalid_parameter_value using message = 'Invalid chat command metadata.';
  end if;

  -- Company runtimes are organization-owned and deliberately have user_id =
  -- null. Personal runtimes remain user-owned. This mirrors
  -- private.can_access_runtime while also requiring live membership below.
  select access.organization_id into caller_organization_id
  from public.runtime_workspace_access as access
  join public.runtime_instances as runtime
    on runtime.id = access.runtime_id
   and runtime.organization_id = access.organization_id
   and runtime.workspace_mode = access.workspace_mode
   and (
     access.workspace_mode = 'company'
     or runtime.user_id = access.user_id
   )
  join public.memberships as membership
    on membership.organization_id = access.organization_id
   and membership.user_id = access.user_id
   and membership.status = 'active'
  where access.runtime_id = target_runtime_id
    and access.user_id = target_user_id
    and access.workspace_mode = target_workspace_mode
    and access.enabled
    and runtime.status = 'ready';

  if caller_organization_id is null then
    raise insufficient_privilege using message = 'Runtime workspace is not available.';
  end if;

  -- Every caller takes locks in this order: command identity, then scoped
  -- session. The partial unique index is a final database-level backstop.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(target_user_id::text || ':' || target_command_id::text, 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      target_user_id::text || ':' || target_scope_digest || ':' || target_session_hash,
      0
    )
  );

  select * into existing
  from public.runtime_chat_commands
  where user_id = target_user_id and command_id = target_command_id
  for update;

  if found then
    -- runtime_id is an execution snapshot, not part of logical idempotency.
    -- Reprovisioning may route the same command retry to a replacement runtime;
    -- the old row must still be reused and must never execute a second time.
    if existing.workspace_mode <> target_workspace_mode
       or existing.execution_mode <> target_execution_mode
       or existing.target_scope_hash <> target_scope_digest
       or existing.session_hash <> target_session_hash
       or existing.payload_hash <> target_payload_hash then
      raise invalid_parameter_value using message = 'Command id was already used for a different request.';
    end if;

    if existing.state in ('accepted', 'running', 'stopping')
       and existing.lease_expires_at <= pg_catalog.clock_timestamp() then
      update public.runtime_chat_commands
      set state = 'uncertain',
          completed_at = coalesce(completed_at, pg_catalog.clock_timestamp()),
          updated_at = pg_catalog.clock_timestamp()
      where id = existing.id
      returning * into existing;

      insert into public.audit_events (
        organization_id, subject_user_id, actor_type, actor_id,
        event_type, object_type, object_id, metadata
      ) values (
        existing.organization_id, target_user_id, 'system', 'hermes-hub',
        'runtime_chat_command.uncertain', 'runtime_chat_command', existing.command_id::text,
        jsonb_build_object(
          'runtime_id', existing.runtime_id,
          'runtime_profile', existing.runtime_profile,
          'workspace_mode', existing.workspace_mode,
          'execution_mode', existing.execution_mode,
          'state', 'uncertain',
          'reason', 'lease_expired'
        )
      );
    end if;

    return jsonb_build_object(
      'disposition', 'reused',
      'state', existing.state,
      'runtime_id', existing.runtime_id,
      'runtime_profile', existing.runtime_profile,
      'assistant_message_id', existing.assistant_message_id,
      'runtime_run_id', existing.runtime_run_id
    );
  end if;

  -- An uncertain predecessor is an explicit reconciliation barrier. It may
  -- have changed an external system, so a new writer cannot be admitted until
  -- the user acknowledges inspection through the status route.
  select * into existing
  from public.runtime_chat_commands as candidate
  where candidate.user_id = target_user_id
    and candidate.target_scope_hash = target_scope_digest
    and candidate.session_hash = target_session_hash
    and candidate.state = 'uncertain'
  order by candidate.created_at desc
  limit 1;

  if found then
    return jsonb_build_object(
      'disposition', 'blocked',
      'blocking_command_id', existing.command_id,
      'state', existing.state,
      'runtime_id', existing.runtime_id,
      'runtime_profile', existing.runtime_profile,
      'assistant_message_id', existing.assistant_message_id,
      'runtime_run_id', existing.runtime_run_id
    );
  end if;

  select * into existing
  from public.runtime_chat_commands as candidate
  where candidate.user_id = target_user_id
    and candidate.target_scope_hash = target_scope_digest
    and candidate.session_hash = target_session_hash
    and candidate.state in ('accepted', 'running', 'stopping')
  order by candidate.created_at desc
  limit 1
  for update;

  if found then
    if existing.lease_expires_at <= pg_catalog.clock_timestamp() then
      update public.runtime_chat_commands
      set state = 'uncertain',
          completed_at = coalesce(completed_at, pg_catalog.clock_timestamp()),
          updated_at = pg_catalog.clock_timestamp()
      where id = existing.id
      returning * into existing;

      insert into public.audit_events (
        organization_id, subject_user_id, actor_type, actor_id,
        event_type, object_type, object_id, metadata
      ) values (
        existing.organization_id, target_user_id, 'system', 'hermes-hub',
        'runtime_chat_command.uncertain', 'runtime_chat_command', existing.command_id::text,
        jsonb_build_object(
          'runtime_id', existing.runtime_id,
          'runtime_profile', existing.runtime_profile,
          'workspace_mode', existing.workspace_mode,
          'execution_mode', existing.execution_mode,
          'state', 'uncertain',
          'reason', 'lease_expired'
        )
      );

      return jsonb_build_object(
        'disposition', 'blocked',
        'blocking_command_id', existing.command_id,
        'state', 'uncertain',
        'runtime_id', existing.runtime_id,
        'runtime_profile', existing.runtime_profile,
        'assistant_message_id', existing.assistant_message_id,
        'runtime_run_id', existing.runtime_run_id
      );
    end if;
    raise lock_not_available using message = 'Another command is already running for this conversation.';
  end if;

  insert into public.runtime_chat_commands (
    organization_id, user_id, runtime_id, runtime_profile, command_id,
    workspace_mode, execution_mode, target_scope_hash, session_hash,
    payload_hash, state
  ) values (
    caller_organization_id, target_user_id, target_runtime_id,
    target_runtime_profile, target_command_id, target_workspace_mode,
    target_execution_mode, target_scope_digest, target_session_hash,
    target_payload_hash, 'accepted'
  ) returning * into existing;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    caller_organization_id, target_user_id, 'system', 'hermes-hub',
    'runtime_chat_command.accepted', 'runtime_chat_command', target_command_id::text,
    jsonb_build_object(
      'runtime_id', target_runtime_id,
      'runtime_profile', target_runtime_profile,
      'workspace_mode', target_workspace_mode,
      'execution_mode', target_execution_mode,
      'state', 'accepted',
      'reason', 'admitted'
    )
  );

  return jsonb_build_object(
    'disposition', 'started',
    'state', existing.state,
    'runtime_id', existing.runtime_id,
    'runtime_profile', existing.runtime_profile,
    'assistant_message_id', existing.assistant_message_id,
    'runtime_run_id', existing.runtime_run_id
  );
end;
$$;

create or replace function public.claim_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid,
  target_runtime_id uuid,
  target_runtime_profile text,
  target_workspace_mode text,
  target_execution_mode text,
  target_scope_digest text,
  target_session_hash text,
  target_payload_hash text
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.claim_runtime_chat_command(
    target_user_id, target_command_id, target_runtime_id,
    target_runtime_profile, target_workspace_mode, target_execution_mode,
    target_scope_digest, target_session_hash, target_payload_hash
  );
$$;

create or replace function private.transition_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid,
  target_state text,
  target_runtime_run_id text default null,
  target_assistant_message_id text default null,
  target_actor_type text default 'system',
  target_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  command public.runtime_chat_commands%rowtype;
begin
  if target_state not in ('running', 'stopping', 'succeeded', 'failed', 'blocked', 'cancelled', 'uncertain', 'resolved') then
    raise invalid_parameter_value using message = 'Invalid chat command transition.';
  end if;
  if target_actor_type not in ('system', 'user') then
    raise invalid_parameter_value using message = 'Invalid chat command actor.';
  end if;
  if target_runtime_run_id is not null and target_runtime_run_id !~ '^[a-zA-Z0-9_-]{1,128}$' then
    raise invalid_parameter_value using message = 'Invalid runtime run id.';
  end if;
  if target_assistant_message_id is not null and target_assistant_message_id !~ '^[a-zA-Z0-9_-]{1,128}$' then
    raise invalid_parameter_value using message = 'Invalid assistant message id.';
  end if;
  if target_assistant_message_id is not null and target_state not in ('succeeded', 'blocked') then
    raise invalid_parameter_value using message = 'Assistant message ids belong only to assistant terminal states.';
  end if;
  if target_reason is not null and length(target_reason) > 80 then
    raise invalid_parameter_value using message = 'Invalid transition reason.';
  end if;
  if target_state = 'resolved'
     and (target_actor_type <> 'user' or target_reason is distinct from 'external_effects_checked') then
    raise insufficient_privilege using message = 'Uncertain work requires explicit user review.';
  end if;

  select * into command
  from public.runtime_chat_commands
  where user_id = target_user_id and command_id = target_command_id
  for update;
  if not found then
    raise no_data_found using message = 'Chat command not found.';
  end if;

  if command.runtime_run_id is not null
     and target_runtime_run_id is not null
     and command.runtime_run_id <> target_runtime_run_id then
    raise invalid_parameter_value using message = 'Runtime run id is immutable.';
  end if;
  if command.assistant_message_id is not null
     and target_assistant_message_id is not null
     and command.assistant_message_id <> target_assistant_message_id then
    raise invalid_parameter_value using message = 'Assistant message id is immutable.';
  end if;

  if target_state in ('succeeded', 'blocked')
     and coalesce(command.assistant_message_id, target_assistant_message_id) is null then
    raise invalid_parameter_value using message = 'An assistant terminal state requires a message id.';
  end if;

  if command.state = 'uncertain' and target_state = 'resolved' then
    null;
  elsif command.state in ('succeeded', 'failed', 'blocked', 'cancelled', 'uncertain', 'resolved') then
    if command.state <> target_state then
      raise invalid_parameter_value using message = 'Terminal chat command state cannot change.';
    end if;
    return jsonb_build_object(
      'state', command.state,
      'runtime_run_id', command.runtime_run_id,
      'assistant_message_id', command.assistant_message_id
    );
  elsif target_state = 'resolved' then
    raise invalid_parameter_value using message = 'Only an uncertain command can be resolved.';
  end if;

  if command.state = 'accepted'
     and target_state not in (
       'running', 'stopping', 'succeeded', 'failed', 'blocked', 'cancelled', 'uncertain'
     ) then
    raise invalid_parameter_value using message = 'Invalid transition from accepted.';
  end if;
  if command.state = 'running'
     and target_state not in ('running', 'stopping', 'succeeded', 'blocked', 'cancelled', 'uncertain') then
    raise invalid_parameter_value using message = 'Invalid transition from running.';
  end if;
  if command.state = 'stopping'
     and target_state not in ('stopping', 'succeeded', 'blocked', 'cancelled', 'uncertain') then
    raise invalid_parameter_value using message = 'Invalid transition from stopping.';
  end if;

  -- running and stopping heartbeats refresh the active-writer lease without an
  -- audit row. The first accepted -> running and running -> stopping changes
  -- still flow through the audited transition below.
  if command.state = target_state and target_state in ('running', 'stopping') then
    update public.runtime_chat_commands
    set runtime_run_id = coalesce(runtime_run_id, target_runtime_run_id),
        lease_expires_at = pg_catalog.clock_timestamp() + interval '35 minutes',
        updated_at = pg_catalog.clock_timestamp()
    where id = command.id
    returning * into command;

    return jsonb_build_object(
      'state', command.state,
      'runtime_run_id', command.runtime_run_id,
      'assistant_message_id', command.assistant_message_id
    );
  end if;

  update public.runtime_chat_commands
  set state = target_state,
      runtime_run_id = coalesce(runtime_run_id, target_runtime_run_id),
      assistant_message_id = case
        when target_state in ('succeeded', 'blocked')
          then coalesce(assistant_message_id, target_assistant_message_id)
        else null
      end,
      started_at = case
        when target_state in ('running', 'stopping') then coalesce(started_at, pg_catalog.clock_timestamp())
        else started_at
      end,
      completed_at = case
        when target_state in ('succeeded', 'failed', 'blocked', 'cancelled', 'uncertain', 'resolved')
          then coalesce(completed_at, pg_catalog.clock_timestamp())
        else null
      end,
      lease_expires_at = case
        when target_state in ('running', 'stopping')
          then pg_catalog.clock_timestamp() + interval '35 minutes'
        else lease_expires_at
      end,
      updated_at = pg_catalog.clock_timestamp()
  where id = command.id
  returning * into command;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    command.organization_id,
    target_user_id,
    target_actor_type,
    case when target_actor_type = 'user' then target_user_id::text else 'hermes-hub' end,
    'runtime_chat_command.' || target_state,
    'runtime_chat_command',
    target_command_id::text,
    jsonb_strip_nulls(jsonb_build_object(
      'runtime_id', command.runtime_id,
      'runtime_profile', command.runtime_profile,
      'workspace_mode', command.workspace_mode,
      'execution_mode', command.execution_mode,
      'state', target_state,
      'reason', target_reason
    ))
  );

  return jsonb_build_object(
    'state', command.state,
    'runtime_run_id', command.runtime_run_id,
    'assistant_message_id', command.assistant_message_id
  );
end;
$$;

create or replace function public.transition_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid,
  target_state text,
  target_runtime_run_id text default null,
  target_assistant_message_id text default null,
  target_actor_type text default 'system',
  target_reason text default null
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.transition_runtime_chat_command(
    target_user_id, target_command_id, target_state, target_runtime_run_id,
    target_assistant_message_id, target_actor_type, target_reason
  );
$$;

-- Reconcile lease expiry in the same transaction that observes it. Callers do
-- not send an app-clock verdict or an expected version: the row lock orders
-- this check against heartbeats, and clock_timestamp() rechecks wall time only
-- after that lock has been acquired.
create or replace function private.reconcile_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  command public.runtime_chat_commands%rowtype;
  reconciled_at timestamptz;
  did_reconcile boolean := false;
begin
  select * into command
  from public.runtime_chat_commands
  where user_id = target_user_id and command_id = target_command_id
  for update;
  if not found then
    raise no_data_found using message = 'Chat command not found.';
  end if;

  if command.state in ('accepted', 'running', 'stopping')
     and command.lease_expires_at <= pg_catalog.clock_timestamp() then
    reconciled_at := pg_catalog.clock_timestamp();
    update public.runtime_chat_commands
    set state = 'uncertain',
        completed_at = coalesce(completed_at, reconciled_at),
        updated_at = reconciled_at
    where id = command.id
    returning * into command;
    did_reconcile := true;

    insert into public.audit_events (
      organization_id, subject_user_id, actor_type, actor_id,
      event_type, object_type, object_id, metadata
    ) values (
      command.organization_id, target_user_id, 'system', 'hermes-hub',
      'runtime_chat_command.uncertain', 'runtime_chat_command', target_command_id::text,
      jsonb_build_object(
        'runtime_id', command.runtime_id,
        'runtime_profile', command.runtime_profile,
        'workspace_mode', command.workspace_mode,
        'execution_mode', command.execution_mode,
        'state', 'uncertain',
        'reason', 'lease_expired'
      )
    );
  end if;

  return jsonb_build_object(
    'reconciled', did_reconcile,
    'state', command.state,
    'runtime_run_id', command.runtime_run_id,
    'assistant_message_id', command.assistant_message_id
  );
end;
$$;

create or replace function public.reconcile_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.reconcile_runtime_chat_command(target_user_id, target_command_id);
$$;

-- A result-unavailable review does not rewrite terminal truth. It records that
-- the owner inspected a succeeded/blocked command whose immutable runtime
-- message can no longer be fetched. Repeated acknowledgements are idempotent.
create or replace function private.review_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid,
  target_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  command public.runtime_chat_commands%rowtype;
  review_time timestamptz;
  did_record boolean := false;
begin
  if target_reason is distinct from 'result_unavailable_checked' then
    raise invalid_parameter_value using message = 'Invalid chat command review reason.';
  end if;

  select * into command
  from public.runtime_chat_commands
  where user_id = target_user_id and command_id = target_command_id
  for update;
  if not found then
    raise no_data_found using message = 'Chat command not found.';
  end if;
  if command.state not in ('succeeded', 'blocked') then
    raise invalid_parameter_value using message = 'Only an assistant terminal result can be reviewed.';
  end if;

  if command.reviewed_at is null then
    review_time := pg_catalog.clock_timestamp();
    update public.runtime_chat_commands
    set reviewed_at = review_time,
        updated_at = review_time
    where id = command.id
    returning * into command;
    did_record := true;

    insert into public.audit_events (
      organization_id, subject_user_id, actor_type, actor_id,
      event_type, object_type, object_id, metadata
    ) values (
      command.organization_id, target_user_id, 'user', target_user_id::text,
      'runtime_chat_command.reviewed', 'runtime_chat_command', target_command_id::text,
      jsonb_build_object(
        'runtime_id', command.runtime_id,
        'runtime_profile', command.runtime_profile,
        'workspace_mode', command.workspace_mode,
        'execution_mode', command.execution_mode,
        'state', command.state,
        'reason', target_reason
      )
    );
  end if;

  return jsonb_build_object(
    'recorded', did_record,
    'state', command.state,
    'reviewed_at', command.reviewed_at,
    'assistant_message_id', command.assistant_message_id
  );
end;
$$;

create or replace function public.review_runtime_chat_command(
  target_user_id uuid,
  target_command_id uuid,
  target_reason text
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.review_runtime_chat_command(
    target_user_id, target_command_id, target_reason
  );
$$;

revoke all on function private.claim_runtime_chat_command(uuid, uuid, uuid, text, text, text, text, text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke all on function private.transition_runtime_chat_command(uuid, uuid, text, text, text, text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke all on function private.reconcile_runtime_chat_command(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke all on function private.review_runtime_chat_command(uuid, uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant execute on function private.claim_runtime_chat_command(uuid, uuid, uuid, text, text, text, text, text, text)
  to service_role;
grant execute on function private.transition_runtime_chat_command(uuid, uuid, text, text, text, text, text)
  to service_role;
grant execute on function private.reconcile_runtime_chat_command(uuid, uuid)
  to service_role;
grant execute on function private.review_runtime_chat_command(uuid, uuid, text)
  to service_role;

revoke all on function public.claim_runtime_chat_command(uuid, uuid, uuid, text, text, text, text, text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke all on function public.transition_runtime_chat_command(uuid, uuid, text, text, text, text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke all on function public.reconcile_runtime_chat_command(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke all on function public.review_runtime_chat_command(uuid, uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant execute on function public.claim_runtime_chat_command(uuid, uuid, uuid, text, text, text, text, text, text)
  to service_role;
grant execute on function public.transition_runtime_chat_command(uuid, uuid, text, text, text, text, text)
  to service_role;
grant execute on function public.reconcile_runtime_chat_command(uuid, uuid)
  to service_role;
grant execute on function public.review_runtime_chat_command(uuid, uuid, text)
  to service_role;
