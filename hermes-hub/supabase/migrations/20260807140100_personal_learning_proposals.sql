-- Agent-proposed learnings ("Saad suggests teaching the company").
--
-- TRUST BOUNDARY: the personal agent drafts proposal files inside its own
-- container (/opt/data/.hub/learning-proposals). The Hub has no read path into
-- a container — the profile API exposes sessions, not files — so the host
-- worker mirrors the drafts into this owner-only table. Mirroring is NOT
-- publication: rows are visible only to the owner, and the only way a draft
-- reaches the Learning Inbox is the owner submitting it through the existing
-- CompanyPublishDialog, so company_learning_candidates RLS still records a
-- genuine human submitted_by. Nothing here crosses the company boundary.

create table public.personal_learning_proposals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  proposal_ref text not null check (proposal_ref ~ '^[A-Za-z0-9_-]{1,64}$'),
  title text not null check (length(title) between 1 and 160),
  summary text not null default '' check (length(summary) <= 1000),
  content text not null check (length(content) between 1 and 20000),
  source_conversation_id text not null default '' check (length(source_conversation_id) <= 160),
  status text not null default 'pending'
    check (status in ('pending', 'submitted', 'dismissed', 'expired')),
  proposed_at timestamptz,
  mirrored_at timestamptz not null default now(),
  resolved_at timestamptz,
  -- Stamped once the worker has deleted (or given up on) the container-side
  -- file for a resolved proposal, so the cleanup claim never repeats.
  cleared_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runtime_id, proposal_ref)
);

create index personal_learning_proposals_owner_idx
  on public.personal_learning_proposals (user_id, status, mirrored_at desc);

alter table public.personal_learning_proposals enable row level security;

create policy "owners view their learning proposals"
on public.personal_learning_proposals
for select to authenticated
using (user_id = (select auth.uid()));

-- Owners resolve a pending proposal exactly once: pending -> submitted (after
-- the human ran the publish dialog) or pending -> dismissed. The worker later
-- deletes the container file for any resolved row.
create policy "owners resolve their learning proposals"
on public.personal_learning_proposals
for update to authenticated
using (user_id = (select auth.uid()) and status = 'pending')
with check (user_id = (select auth.uid()) and status in ('submitted', 'dismissed'));

revoke all on public.personal_learning_proposals from public, anon, authenticated;
grant select on public.personal_learning_proposals to authenticated;
grant update (status, resolved_at, updated_at) on public.personal_learning_proposals to authenticated;

-- Worker mirror path. Insert-only and idempotent: a proposal's content is
-- whatever the file said the first time; re-mirroring never rewrites it.
create or replace function public.mirror_personal_learning_proposal(
  target_runtime_id uuid,
  target_proposal_ref text,
  target_title text,
  target_summary text,
  target_content text,
  target_source_conversation_id text default '',
  target_proposed_at timestamptz default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner record;
  recorded_id uuid;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_proposal_ref !~ '^[A-Za-z0-9_-]{1,64}$'
     or target_title is null or length(target_title) not between 1 and 160
     or length(coalesce(target_summary, '')) > 1000
     or target_content is null or length(target_content) not between 1 and 20000
     or length(coalesce(target_source_conversation_id, '')) > 160 then
    raise check_violation using message = 'Invalid learning proposal.';
  end if;

  select organization_id, user_id into owner
  from public.runtime_instances where id = target_runtime_id;
  if owner.user_id is null then
    raise object_not_in_prerequisite_state using message = 'Runtime has no owner.';
  end if;

  insert into public.personal_learning_proposals (
    organization_id, user_id, runtime_id, proposal_ref,
    title, summary, content, source_conversation_id, proposed_at
  ) values (
    owner.organization_id, owner.user_id, target_runtime_id, target_proposal_ref,
    target_title, coalesce(target_summary, ''), target_content,
    coalesce(target_source_conversation_id, ''), target_proposed_at
  )
  on conflict (runtime_id, proposal_ref) do nothing
  returning id into recorded_id;
  return recorded_id;
end;
$$;

revoke all on function public.mirror_personal_learning_proposal(uuid, text, text, text, text, text, timestamptz) from public, anon;
grant execute on function public.mirror_personal_learning_proposal(uuid, text, text, text, text, text, timestamptz) to authenticated;

-- Cleanup claim: resolved rows whose container-side file still exists. Stamp
-- then return (same shape as the approval notifier) so a worker crash costs at
-- most one orphaned file — which the agent's own 3-pending cap absorbs —
-- rather than a repeated delete loop.
create or replace function public.claim_cleared_learning_proposals(
  target_runtime_id uuid
)
returns table (proposal_ref text, proposal_status text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  return query
  update public.personal_learning_proposals as row
  set cleared_at = now(), updated_at = now()
  where row.runtime_id = target_runtime_id
    and row.status in ('submitted', 'dismissed')
    and row.cleared_at is null
  returning row.proposal_ref, row.status;
end;
$$;

revoke all on function public.claim_cleared_learning_proposals(uuid) from public, anon;
grant execute on function public.claim_cleared_learning_proposals(uuid) to authenticated;

-- Reconciliation: a pending row whose file vanished (the agent expired it, or
-- the owner deleted it in-container) stops showing in the Hub.
create or replace function public.expire_missing_learning_proposals(
  target_runtime_id uuid,
  live_refs text[]
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  expired_count integer;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  update public.personal_learning_proposals
  set status = 'expired', resolved_at = now(), cleared_at = now(), updated_at = now()
  where runtime_id = target_runtime_id
    and status = 'pending'
    and proposal_ref <> all (coalesce(live_refs, '{}'::text[]));
  get diagnostics expired_count = row_count;
  return expired_count;
end;
$$;

revoke all on function public.expire_missing_learning_proposals(uuid, text[]) from public, anon;
grant execute on function public.expire_missing_learning_proposals(uuid, text[]) to authenticated;
