-- The write path for the Hermes Kanban board.
--
-- 20260806191006 mirrors the board *into* the Hub so a person can watch agent
-- work. This is the other direction: a person creates a task, comments on it,
-- unblocks it, or archives it from the dashboard, and the runtime worker turns
-- that into a `hermes kanban …` invocation inside the container. The runtime's
-- dispatcher (60s, `kanban.dispatch_in_gateway: true`) then works the task on
-- its own — the Hub never needs a persistent connection to the runtime.
--
-- Shape follows `company_config_jobs` (20260806024713): a queue table the worker
-- claims atomically (status=queued, claimed_by is null → running), executes, and
-- completes. The worker never holds INSERT — rows arrive only through
-- `enqueue_agent_task_op`, whose SECURITY DEFINER body re-derives authorization
-- from `runtime_workspace_access` (the same table `resolveAuthorizedRuntime`
-- trusts for chat) so a caller can only enqueue against a runtime they own.
--
-- CLI surface verified against hermes-agent@1be70d6 on the live pilot:
--   create <title> [--body] [--assignee] [--priority] [--parent] [--json] [--idempotency-key]
--   comment <task_id> <text> [--author]
--   unblock <task_id…> [--reason]
--   archive <task_id…>
-- `create --json` echoes the created task, so the worker records its id back
-- here; `--idempotency-key` (set to the op id) makes a retried create a no-op.

create table public.runtime_agent_task_ops (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  requested_by uuid not null references auth.users(id) on delete cascade,
  op text not null check (op in ('create', 'comment', 'unblock', 'archive')),
  -- create:
  title text check (title is null or length(title) between 1 and 500),
  body text check (body is null or length(body) <= 20000),
  assignee text check (assignee is null or length(assignee) <= 128),
  priority integer not null default 0 check (priority between 0 and 9),
  parent_task_id text check (parent_task_id is null or length(parent_task_id) between 1 and 128),
  -- comment / unblock / archive target an existing task:
  target_task_id text check (target_task_id is null or length(target_task_id) between 1 and 128),
  -- comment body, or unblock reason:
  note text check (note is null or length(note) <= 8000),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'done', 'failed')),
  -- create records the new task id here once the CLI echoes it:
  created_task_id text check (created_task_id is null or length(created_task_id) <= 128),
  result text check (result is null or length(result) <= 8000),
  error text check (error is null or length(error) <= 2000),
  claimed_by uuid references auth.users(id),
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Every op except create names the task it acts on; create names a title.
  constraint task_op_shape check (
    (op = 'create' and title is not null and target_task_id is null)
    or (op <> 'create' and target_task_id is not null and title is null)
  )
);

-- The worker's claim scan: oldest queued op per runtime it serves.
create index runtime_agent_task_ops_claim_idx
  on public.runtime_agent_task_ops (runtime_id, created_at)
  where status = 'queued';
-- The owner's own recent ops, newest first (the dashboard's "pending actions").
create index runtime_agent_task_ops_requester_idx
  on public.runtime_agent_task_ops (requested_by, created_at desc);

alter table public.runtime_agent_task_ops enable row level security;

-- Readers: the person who requested the op, and the worker that serves the
-- runtime. Both are `authenticated`; the policies keep them to their own rows.
create policy "requesters read their task ops"
on public.runtime_agent_task_ops
for select to authenticated
using (
  requested_by = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

create policy "assigned workers read task ops for their runtimes"
on public.runtime_agent_task_ops
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

-- Only the worker updates a row (to claim it and to record the outcome). There
-- is deliberately no owner UPDATE policy: a person changes a task by enqueuing a
-- new op, never by editing the queue. Mirrors company_config_jobs.
create policy "assigned workers advance task ops"
on public.runtime_agent_task_ops
for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.runtime_agent_task_ops from public, anon, authenticated;
grant select (
  id, organization_id, runtime_id, requested_by, op, title, body, assignee,
  priority, parent_task_id, target_task_id, note, status, created_task_id,
  result, error, claimed_at, lease_expires_at, completed_at, created_at, updated_at
) on public.runtime_agent_task_ops to authenticated;
-- The worker writes exactly these columns as it claims and completes an op.
grant update (
  status, created_task_id, result, error, claimed_by, claimed_at,
  lease_expires_at, completed_at, updated_at
) on public.runtime_agent_task_ops to authenticated;

-- Enqueue path. The definer re-checks that the caller owns the target runtime
-- via `runtime_workspace_access` (RLS is bypassed inside a definer, so the
-- membership is checked explicitly against auth.uid()). Returns the op id.
create or replace function public.enqueue_agent_task_op(
  target_runtime_id uuid,
  target_op text,
  target_title text default null,
  target_body text default null,
  target_assignee text default null,
  target_priority integer default 0,
  target_parent_task_id text default null,
  target_task_id text default null,
  target_note text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  access_row public.runtime_workspace_access%rowtype;
  queued_count integer;
  effective_assignee text;
  new_id uuid;
begin
  if target_op not in ('create', 'comment', 'unblock', 'archive') then
    raise check_violation using message = 'Unknown task operation.';
  end if;

  -- Authorization: the caller must have an enabled workspace bound to this exact
  -- runtime. `runtime_id` is the same column resolveAuthorizedRuntime trusts for
  -- chat routing, so the task path can never target a runtime chat could not.
  select access.* into access_row
  from public.runtime_workspace_access as access
  where access.runtime_id = target_runtime_id
    and access.user_id = (select auth.uid())
    and access.enabled = true
  limit 1;
  if not found then
    raise insufficient_privilege using message = 'You do not have access to that runtime.';
  end if;

  -- A runaway proposer must not be able to flood the board. 50 unclaimed ops on
  -- one runtime is far past any real backlog a person would queue by hand.
  select count(*) into queued_count
  from public.runtime_agent_task_ops
  where runtime_id = target_runtime_id and status = 'queued';
  if queued_count >= 50 then
    raise check_violation using message = 'Too many pending task actions on this runtime.';
  end if;

  if target_op = 'create' then
    if coalesce(length(trim(target_title)), 0) = 0 then
      raise check_violation using message = 'A task needs a title.';
    end if;
    -- Default the assignee to the caller's own profile, so a plain "new task"
    -- lands on their Saad rather than unassigned.
    effective_assignee := coalesce(nullif(trim(target_assignee), ''), access_row.runtime_profile);
    insert into public.runtime_agent_task_ops (
      organization_id, runtime_id, requested_by, op,
      title, body, assignee, priority, parent_task_id
    ) values (
      access_row.organization_id, target_runtime_id, (select auth.uid()), 'create',
      left(trim(target_title), 500), nullif(target_body, ''), effective_assignee,
      greatest(0, least(9, coalesce(target_priority, 0))),
      nullif(trim(target_parent_task_id), '')
    )
    returning id into new_id;
  else
    if coalesce(length(trim(target_task_id)), 0) = 0 then
      raise check_violation using message = 'This action needs a task id.';
    end if;
    if target_op = 'comment' and coalesce(length(trim(target_note)), 0) = 0 then
      raise check_violation using message = 'A comment needs text.';
    end if;
    insert into public.runtime_agent_task_ops (
      organization_id, runtime_id, requested_by, op, target_task_id, note
    ) values (
      access_row.organization_id, target_runtime_id, (select auth.uid()), target_op,
      trim(target_task_id), nullif(target_note, '')
    )
    returning id into new_id;
  end if;

  return new_id;
end;
$$;

revoke all on function public.enqueue_agent_task_op(
  uuid, text, text, text, text, integer, text, text, text
) from public, anon;
grant execute on function public.enqueue_agent_task_op(
  uuid, text, text, text, text, integer, text, text, text
) to authenticated;
