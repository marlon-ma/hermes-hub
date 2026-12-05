-- Agent-to-agent messages, with the Hub as the peer registry.
--
-- Upstream hermes-agent v0.21 lets one bot message another (`hermes peer dm`,
-- the Bot Chat session), but every peer's address and key must sit in the
-- caller's own config, and our runtime containers cannot reach each other at
-- all. So the exchange rides through here: the sending Agent's registry
-- sidecar enqueues a row, the runtime worker that serves the *target* runtime
-- claims it and posts the message as a Bot Chat turn on the target profile,
-- and the reply lands back on the row for the sender to read.
--
-- Visibility follows the Hub's existing sharing model: an Agent may message an
-- Agent its owner also owns, an Agent shared with its owner (runner or better),
-- or an Agent on a company runtime. Nothing else resolves.

create table public.agent_peer_messages (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  sender_installation_id uuid not null references public.agent_installations(id) on delete cascade,
  sender_runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  sender_slug text not null check (sender_slug ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  target_installation_id uuid not null references public.agent_installations(id) on delete cascade,
  target_runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  target_profile text not null default 'default' check (target_profile ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  body text not null check (char_length(body) between 1 and 8000),
  reply text check (reply is null or char_length(reply) <= 16000),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed')),
  error_message text check (error_message is null or char_length(error_message) <= 500),
  session_id text check (session_id is null or char_length(session_id) <= 200),
  idempotency_key text check (idempotency_key is null or char_length(idempotency_key) between 1 and 200),
  claimed_by uuid references auth.users(id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index agent_peer_messages_target_queue_idx
  on public.agent_peer_messages (target_runtime_id, created_at)
  where status in ('queued', 'running');
create index agent_peer_messages_sender_idx
  on public.agent_peer_messages (sender_installation_id, created_at desc);
create index agent_peer_messages_target_idx
  on public.agent_peer_messages (target_installation_id, created_at desc);
create unique index agent_peer_messages_idempotency_idx
  on public.agent_peer_messages (sender_installation_id, idempotency_key)
  where idempotency_key is not null;

alter table public.agent_peer_messages enable row level security;

-- Owners of either side read the thread; the worker serving the target
-- runtime reads and claims its queue. Inserts happen only through the RPC.
create policy "peer message parties and target worker read"
  on public.agent_peer_messages for select to authenticated
  using (
    exists (
      select 1 from public.agent_installations as installation
      where installation.id in (sender_installation_id, target_installation_id)
        and installation.owner_user_id = (select auth.uid())
    )
    or (select private.runtime_worker_serves_runtime(target_runtime_id))
    or (select private.runtime_worker_serves_runtime(sender_runtime_id))
  );

create policy "target worker claims and completes peer messages"
  on public.agent_peer_messages for update to authenticated
  using ((select private.runtime_worker_serves_runtime(target_runtime_id)))
  with check ((select private.runtime_worker_serves_runtime(target_runtime_id)));

revoke all on public.agent_peer_messages from public, anon, authenticated;
grant select on public.agent_peer_messages to authenticated;
grant update (
  status, reply, error_message, session_id, claimed_by, claimed_at,
  lease_expires_at, started_at, completed_at, updated_at
) on public.agent_peer_messages to authenticated;

-- Resolve the recipient the sender named: an installation id, an agent
-- definition id, or a slug (exact, or the registrar's runtime-scoped form).
create or replace function private.resolve_peer_message_target(
  sender public.agent_installations,
  target_recipient text
)
returns public.agent_installations
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient text := trim(coalesce(target_recipient, ''));
  candidate public.agent_installations%rowtype;
  target_mode text;
  shared boolean;
begin
  if recipient = '' or char_length(recipient) > 120 then
    raise check_violation using message = 'A recipient (agent slug or id) is required.';
  end if;

  select installation.* into candidate
  from public.agent_installations as installation
  join public.agent_definitions as definition on definition.id = installation.agent_definition_id
  where installation.organization_id = sender.organization_id
    and installation.status = 'active'
    and installation.id <> sender.id
    and (
      (recipient ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        and (installation.id = recipient::uuid or definition.id = recipient::uuid))
      or definition.slug = recipient
      or definition.slug = left(recipient, 53) || '-' || left(replace(installation.runtime_id::text, '-', ''), 8)
    )
  order by
    -- Prefer the sender's own agents, then exact slug matches.
    (installation.owner_user_id = sender.owner_user_id) desc,
    (definition.slug = recipient) desc,
    installation.created_at
  limit 1;

  if candidate.id is null then
    raise no_data_found using message = 'No active Agent matches that recipient.';
  end if;

  select runtime.workspace_mode into target_mode
  from public.runtime_instances as runtime where runtime.id = candidate.runtime_id;

  shared := exists (
    select 1 from public.agent_share_grants as grant_row
    where grant_row.agent_definition_id = candidate.agent_definition_id
      and grant_row.revoked_at is null
      and (grant_row.expires_at is null or grant_row.expires_at > now())
      and grant_row.role in ('runner', 'collaborator', 'manager')
      and (
        (grant_row.grantee_type = 'user' and grant_row.grantee_user_id = sender.owner_user_id)
        or (grant_row.grantee_type = 'organization' and grant_row.grantee_organization_id = sender.organization_id)
      )
  );

  if candidate.owner_user_id <> sender.owner_user_id and not shared and coalesce(target_mode, '') <> 'company' then
    raise insufficient_privilege using message = 'That Agent is not shared with this Agent''s owner.';
  end if;
  return candidate;
end;
$$;

-- Sidecar entry point: the sending runtime is pinned by the registrar, never
-- by the caller. Returns the queued row's id and the resolved recipient.
create or replace function public.enqueue_agent_peer_message(
  target_runtime_id uuid,
  target_sender_slug text,
  target_sender_installation_id text,
  target_recipient text,
  target_body text,
  target_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  sender public.agent_installations%rowtype;
  sender_slug text;
  recipient public.agent_installations%rowtype;
  recipient_name text;
  recipient_slug text;
  existing_id uuid;
  message_id uuid;
begin
  sender := private.resolve_runtime_installation(
    target_runtime_id, target_sender_slug, target_sender_installation_id
  );
  select definition.slug into sender_slug
  from public.agent_definitions as definition where definition.id = sender.agent_definition_id;
  if target_body is null or char_length(trim(target_body)) not between 1 and 8000 then
    raise check_violation using message = 'A message between 1 and 8000 characters is required.';
  end if;
  if target_idempotency_key is not null
     and (char_length(target_idempotency_key) not between 1 and 200) then
    raise check_violation using message = 'The idempotency key is invalid.';
  end if;

  recipient := private.resolve_peer_message_target(sender, target_recipient);
  select definition.slug, coalesce(nullif(recipient.display_name, ''), definition.name)
    into recipient_slug, recipient_name
  from public.agent_definitions as definition where definition.id = recipient.agent_definition_id;

  if target_idempotency_key is not null then
    select id into existing_id from public.agent_peer_messages
    where sender_installation_id = sender.id and idempotency_key = target_idempotency_key;
    if existing_id is not null then
      return jsonb_build_object('message_id', existing_id, 'recipient', recipient_slug,
                                'recipient_name', recipient_name, 'replayed', true);
    end if;
  end if;

  insert into public.agent_peer_messages (
    organization_id, sender_installation_id, sender_runtime_id, sender_slug,
    target_installation_id, target_runtime_id, target_profile, body, idempotency_key
  ) values (
    sender.organization_id, sender.id, sender.runtime_id, sender_slug,
    recipient.id, recipient.runtime_id, recipient.profile, trim(target_body), target_idempotency_key
  )
  returning id into message_id;

  return jsonb_build_object('message_id', message_id, 'recipient', recipient_slug,
                            'recipient_name', recipient_name, 'replayed', false);
end;
$$;

-- Sender-side poll. Only the sending runtime's registrar may read a message.
create or replace function public.agent_peer_message_status(
  target_runtime_id uuid,
  target_message_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  row_record public.agent_peer_messages%rowtype;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;
  if target_message_id is null
    or target_message_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Message id is invalid.';
  end if;
  select * into row_record from public.agent_peer_messages
  where id = target_message_id::uuid and sender_runtime_id = target_runtime_id;
  if row_record.id is null then
    raise insufficient_privilege using message = 'This runtime did not send that message.';
  end if;
  return jsonb_build_object(
    'message_id', row_record.id,
    'status', row_record.status,
    'reply', row_record.reply,
    'error_message', row_record.error_message,
    'created_at', row_record.created_at,
    'completed_at', row_record.completed_at
  );
end;
$$;

revoke all on function private.resolve_peer_message_target(public.agent_installations, text) from public, anon;
revoke all on function public.enqueue_agent_peer_message(uuid, text, text, text, text, text) from public, anon;
revoke all on function public.agent_peer_message_status(uuid, text) from public, anon;
grant execute on function private.resolve_peer_message_target(public.agent_installations, text) to authenticated;
grant execute on function public.enqueue_agent_peer_message(uuid, text, text, text, text, text) to authenticated;
grant execute on function public.agent_peer_message_status(uuid, text) to authenticated;
