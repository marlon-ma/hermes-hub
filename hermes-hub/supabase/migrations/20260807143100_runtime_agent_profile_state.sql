-- Owner-only mirror of each profile's memory files and config essentials.
--
-- "A private agent your employer cannot read" is only credible when the OWNER
-- can read everything it retains. The profile API has no memory endpoint, so
-- the Runtime Worker mirrors MEMORY.md / USER.md / config essentials per
-- profile via the established docker-exec-cat pattern (agent_memory_sync.py).
--
-- Privacy shape, deliberately stricter than every other mirror:
--   * RLS is OWNER-ONLY. No share-grant path, no org path, no worker read
--     policy. Memory content never renders for a grantee.
--   * Content is size-capped (20k chars, truncated worker-side) and read from
--     a path allowlist the worker builds from validated profile names only.
--   * The original spec said "never ship memory through Supabase"; the
--     worker-mirror was chosen instead (recorded deviation) because the Hub
--     has no operator-free loopback path to the runtime. The compensations
--     above are the price of that call.

create table public.runtime_agent_profile_state (
  id uuid primary key default gen_random_uuid(),
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  -- 'default' is the home root (/opt/data); anything else is /opt/data/profiles/<profile>.
  profile text not null check (profile ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
  model text check (model is null or char_length(model) <= 128),
  toolsets jsonb not null default '[]'::jsonb check (jsonb_typeof(toolsets) = 'array'),
  memory_content text not null default '' check (char_length(memory_content) <= 20000),
  user_content text not null default '' check (char_length(user_content) <= 20000),
  -- Untruncated lengths, so the char-budget meter stays honest even when the
  -- mirrored content was capped.
  memory_chars integer not null default 0 check (memory_chars >= 0),
  user_chars integer not null default 0 check (user_chars >= 0),
  memory_char_limit integer check (memory_char_limit is null or memory_char_limit > 0),
  user_char_limit integer check (user_char_limit is null or user_char_limit > 0),
  curator jsonb not null default '{}'::jsonb check (jsonb_typeof(curator) = 'object'),
  synced_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runtime_id, profile)
);

create index runtime_agent_profile_state_owner_idx
  on public.runtime_agent_profile_state (user_id, runtime_id);

-- Full-snapshot reconcile, same guard shape as sync_runtime_agent_routines:
-- SECURITY DEFINER gated on runtime_worker_serves_runtime, so the worker never
-- holds direct DML on memory content.
create or replace function public.sync_runtime_agent_profile_state(
  p_runtime_id uuid,
  p_profiles jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_org uuid;
  target_user uuid;
begin
  if not (select private.runtime_worker_serves_runtime(p_runtime_id)) then
    raise insufficient_privilege using message = 'A Runtime Worker can only sync profile state for its own runtime.';
  end if;
  if jsonb_typeof(p_profiles) <> 'array' then
    raise invalid_parameter_value using message = 'Profile snapshot must be a JSON array.';
  end if;
  if jsonb_array_length(p_profiles) > 50 then
    raise invalid_parameter_value using message = 'Too many profiles in one snapshot.';
  end if;

  select runtime.organization_id, runtime.user_id
    into target_org, target_user
  from public.runtime_instances as runtime
  where runtime.id = p_runtime_id;

  if target_org is null or target_user is null then
    raise object_not_in_prerequisite_state using message = 'Runtime instance is not registered.';
  end if;

  -- The container is the source of truth: a profile deleted inside the runtime
  -- must not leave stale memory lingering in the Hub.
  delete from public.runtime_agent_profile_state
  where runtime_id = p_runtime_id
    and profile not in (
      select item->>'profile'
      from jsonb_array_elements(p_profiles) as item
      where item->>'profile' is not null
    );

  insert into public.runtime_agent_profile_state (
    runtime_id, organization_id, user_id, profile, model, toolsets,
    memory_content, user_content, memory_chars, user_chars,
    memory_char_limit, user_char_limit, curator, synced_at, updated_at
  )
  select
    p_runtime_id,
    target_org,
    target_user,
    item->>'profile',
    left(nullif(item->>'model', ''), 128),
    case when jsonb_typeof(item->'toolsets') = 'array' then item->'toolsets' else '[]'::jsonb end,
    left(coalesce(item->>'memory_content', ''), 20000),
    left(coalesce(item->>'user_content', ''), 20000),
    greatest(coalesce((item->>'memory_chars')::integer, 0), 0),
    greatest(coalesce((item->>'user_chars')::integer, 0), 0),
    nullif(item->>'memory_char_limit', '')::integer,
    nullif(item->>'user_char_limit', '')::integer,
    case when jsonb_typeof(item->'curator') = 'object' then item->'curator' else '{}'::jsonb end,
    now(),
    now()
  from jsonb_array_elements(p_profiles) as item
  where item->>'profile' ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
  on conflict (runtime_id, profile) do update set
    model = excluded.model,
    toolsets = excluded.toolsets,
    memory_content = excluded.memory_content,
    user_content = excluded.user_content,
    memory_chars = excluded.memory_chars,
    user_chars = excluded.user_chars,
    memory_char_limit = excluded.memory_char_limit,
    user_char_limit = excluded.user_char_limit,
    curator = excluded.curator,
    synced_at = excluded.synced_at,
    updated_at = excluded.updated_at;
end;
$$;

revoke all on function public.sync_runtime_agent_profile_state(uuid, jsonb) from public, anon;
grant execute on function public.sync_runtime_agent_profile_state(uuid, jsonb) to authenticated;

alter table public.runtime_agent_profile_state enable row level security;

-- OWNER ONLY. Deliberately no share-grant clause and no worker-view clause:
-- nothing but the person the runtime belongs to can ever select memory.
create policy "owners view their profile state" on public.runtime_agent_profile_state
for select to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
);

-- Writes flow only through the SECURITY DEFINER RPC above; no direct DML grants.
revoke all on public.runtime_agent_profile_state from public, anon, authenticated;
grant select (
  id, runtime_id, organization_id, user_id, profile, model, toolsets,
  memory_content, user_content, memory_chars, user_chars,
  memory_char_limit, user_char_limit, curator, synced_at, created_at, updated_at
) on public.runtime_agent_profile_state to authenticated;
