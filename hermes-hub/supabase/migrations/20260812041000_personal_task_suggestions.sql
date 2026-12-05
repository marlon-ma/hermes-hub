-- Task suggestions: the confirmation gate between "Saad thinks this is work"
-- and "a card exists on the board".
--
-- Today an agent can only create a card by calling kanban_create inside the
-- container, which executes immediately with no Hub-side proposal, confirmation,
-- or audit. And the Hub's op queue is not a safe place to park a proposal: the
-- worker claims every queued row and runs it, so a "proposed" op would execute.
--
-- So proposals live in their own table and never touch the execution path.
-- Accepting one is an ordinary user-authored enqueue_agent_task_op call, which
-- keeps the ownership model honest: the employee remains the requester of every
-- card that reaches the board, with the agent recorded as the suggester.
--
-- Idempotency: (runtime_id, idempotency_key) is unique, so a retried suggestion
-- for the same conversation turn collapses instead of stacking duplicates.

create table if not exists public.personal_task_suggestions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (length(title) between 1 and 500),
  body text check (body is null or length(body) <= 20000),
  assignee text check (assignee is null or length(assignee) <= 128),
  -- Where the suggestion came from, so the Hub can link back to the moment.
  source_conversation_id text check (source_conversation_id is null or length(source_conversation_id) <= 200),
  suggested_by text not null default 'agent' check (suggested_by in ('agent', 'hub')),
  reason text check (reason is null or length(reason) <= 2000),
  status text not null default 'suggested' check (status in ('suggested', 'accepted', 'dismissed')),
  created_task_id text check (created_task_id is null or length(created_task_id) <= 128),
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  unique (runtime_id, idempotency_key)
);

create index if not exists personal_task_suggestions_user_pending_idx
  on public.personal_task_suggestions (user_id, status, created_at desc);
create index if not exists personal_task_suggestions_runtime_idx
  on public.personal_task_suggestions (runtime_id);

alter table public.personal_task_suggestions enable row level security;

-- The owner sees and decides their own suggestions. Nobody else reads them:
-- a suggestion quotes the conversation that produced it.
create policy "owners read their task suggestions"
on public.personal_task_suggestions
for select to authenticated
using (user_id = (select auth.uid()));

create policy "owners decide their task suggestions"
on public.personal_task_suggestions
for update to authenticated
using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));

grant select on public.personal_task_suggestions to authenticated;
grant update (status, created_task_id, decided_at) on public.personal_task_suggestions to authenticated;

-- ---------------------------------------------------------------------------
-- Agent-side entry point.
--
-- Called by the in-container registrar identity (the same principal that
-- registers agent definitions), which is pinned to exactly one personal
-- runtime. The owner is derived from the runtime, never from the caller's
-- arguments, so a registrar cannot file a suggestion into someone else's queue.
-- ---------------------------------------------------------------------------
create or replace function private.suggest_runtime_task(
  target_runtime_id uuid,
  target_title text,
  target_body text default null,
  target_assignee text default null,
  target_source_conversation_id text default null,
  target_reason text default null,
  target_idempotency_key text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  runtime_row public.runtime_instances%rowtype;
  pending_count integer;
  new_id uuid;
  effective_key text;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This runtime is not yours to suggest for.';
  end if;
  if coalesce(length(trim(target_title)), 0) = 0 then
    raise check_violation using message = 'A suggestion needs a title.';
  end if;

  select * into runtime_row from public.runtime_instances where id = target_runtime_id;
  if not found then
    raise check_violation using message = 'Unknown runtime.';
  end if;

  -- A capped inbox: an agent that suggests without bound is noise, not help.
  select count(*) into pending_count
  from public.personal_task_suggestions
  where runtime_id = target_runtime_id and status = 'suggested';
  if pending_count >= 25 then
    raise check_violation using message = 'Too many pending suggestions on this runtime.';
  end if;

  effective_key := coalesce(nullif(trim(target_idempotency_key), ''), gen_random_uuid()::text);

  insert into public.personal_task_suggestions (
    organization_id, runtime_id, user_id, title, body, assignee,
    source_conversation_id, suggested_by, reason, idempotency_key
  ) values (
    runtime_row.organization_id, target_runtime_id, runtime_row.user_id,
    left(trim(target_title), 500), nullif(target_body, ''), nullif(trim(target_assignee), ''),
    nullif(trim(target_source_conversation_id), ''), 'agent',
    nullif(trim(target_reason), ''), effective_key
  )
  on conflict (runtime_id, idempotency_key) do update
    set title = excluded.title
  returning id into new_id;

  return new_id;
end;
$$;

revoke all on function private.suggest_runtime_task(uuid, text, text, text, text, text, text) from public, anon;
grant execute on function private.suggest_runtime_task(uuid, text, text, text, text, text, text) to authenticated;

create or replace function public.suggest_runtime_task(
  target_runtime_id uuid,
  target_title text,
  target_body text default null,
  target_assignee text default null,
  target_source_conversation_id text default null,
  target_reason text default null,
  target_idempotency_key text default null
)
returns uuid
language sql
security definer
set search_path = ''
as $$
  select private.suggest_runtime_task(
    target_runtime_id, target_title, target_body, target_assignee,
    target_source_conversation_id, target_reason, target_idempotency_key
  );
$$;

revoke all on function public.suggest_runtime_task(uuid, text, text, text, text, text, text) from public, anon;
grant execute on function public.suggest_runtime_task(uuid, text, text, text, text, text, text) to authenticated;
