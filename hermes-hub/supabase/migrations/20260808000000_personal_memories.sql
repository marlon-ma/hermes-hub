-- Personal distilled memories: Know Yourself memory.db mirrored to Supabase.
--
-- The runtime worker distills imported chat archives into structured memory
-- rows inside the owner's container (knowyourself/memory.db). After each
-- distill it calls sync_personal_memories() (SECURITY DEFINER) so the Memory
-- page can list/search them with normal RLS, and so they survive container
-- resets. Dropped rows (curated away on a re-run) are marked, never deleted.

create table public.personal_memories (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id text not null,
  job_id uuid,
  content text not null check (char_length(content) between 1 and 2000),
  kind text not null default 'fact' check (kind in ('fact', 'preference', 'decision', 'project', 'other')),
  importance integer not null default 1 check (importance between 1 and 3),
  sensitivity text not null default 'none',
  status text not null default 'approved' check (status in ('approved', 'dropped')),
  scope text not null default 'actor',
  actor_id text,
  source_type text not null default 'imported_archive',
  source_anchor text,
  observed_at timestamptz,
  valid_from timestamptz,
  valid_to timestamptz,
  retrieval_count integer not null default 0,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, id)
);

alter table public.personal_memories enable row level security;

create policy "owner reads personal memories"
  on public.personal_memories for select to authenticated
  using (user_id = auth.uid());

create index personal_memories_owner_kind_idx
  on public.personal_memories (user_id, kind);
create index personal_memories_owner_updated_idx
  on public.personal_memories (user_id, updated_at desc);
create index personal_memories_job_idx
  on public.personal_memories (job_id);

create or replace function public.sync_personal_memories(
  p_organization_id uuid,
  p_user_id uuid,
  p_runtime_id text,
  p_job_id uuid,
  p_rows jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  row jsonb;
begin
  for row in select * from jsonb_array_elements(p_rows) loop
    insert into public.personal_memories (
      id, organization_id, user_id, runtime_id, job_id, content, kind, importance,
      sensitivity, status, scope, actor_id, source_type, source_anchor, observed_at,
      valid_from, valid_to, retrieval_count, metadata, created_at, updated_at
    ) values (
      (row->>'id')::uuid,
      p_organization_id,
      p_user_id,
      p_runtime_id,
      p_job_id,
      row->>'content',
      coalesce(row->>'kind', 'fact'),
      coalesce((row->>'importance')::int, 1),
      coalesce(row->>'sensitivity', 'none'),
      coalesce(row->>'status', 'approved'),
      coalesce(row->>'scope', 'actor'),
      row->>'actor_id',
      coalesce(row->>'source_type', 'imported_archive'),
      row->>'source_anchor',
      (row->>'observed_at')::timestamptz,
      (row->>'valid_from')::timestamptz,
      (row->>'valid_to')::timestamptz,
      coalesce((row->>'retrieval_count')::int, 0),
      coalesce(row->>'metadata', '{}')::jsonb,
      now(),
      now()
    )
    on conflict (user_id, id) do update set
      content = excluded.content,
      kind = excluded.kind,
      importance = excluded.importance,
      sensitivity = excluded.sensitivity,
      status = excluded.status,
      source_anchor = excluded.source_anchor,
      metadata = excluded.metadata,
      updated_at = now();
  end loop;

  -- A curated-away row (gone from memory.db on a re-distill) is marked dropped.
  update public.personal_memories
    set status = 'dropped', updated_at = now()
    where user_id = p_user_id
      and job_id = p_job_id
      and id not in (
        select (r->>'id')::uuid from jsonb_array_elements(p_rows) r
      );
end;
$$;

grant execute on function public.sync_personal_memories
  to authenticated, service_role;

-- The memory surfaces read these tables with the caller's own session, so
-- authenticated needs SELECT (RLS still scopes every row to the owner).
grant select on public.personal_memories to authenticated;
grant select on public.runtime_agent_profile_state to authenticated;
grant select on public.personal_agent_setups to authenticated;
