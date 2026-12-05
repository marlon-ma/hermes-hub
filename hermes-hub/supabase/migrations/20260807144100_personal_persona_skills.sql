-- Persona + skills mirrors for the personal runtime.
--
-- personal_persona_state — SOUL.md mirrored out of the container (there is no
-- profile-API read surface for it; the worker `docker exec cat`s it, the same
-- pattern as MEMORY.md). Writes go the other way through personal_runtime_ops
-- (op_kind = 'soul_write'): the worker stages the new content over stdin,
-- keeps a versioned backup next to the file, and SOUL.md is re-read by the
-- gateway on every message — no restart needed.
--
-- personal_skills_mirror — the installed-skill inventory. Verified read-only on
-- the pilot 2026-08-07: `hermes skills list` exists but renders a rich table
-- with truncated names and no --json, so the worker reads the skill directories
-- directly (SKILL.md frontmatter) and the enable state from config.yaml's
-- `skills.disabled` list (hermes_cli/skills_config.py). Source is derived from
-- location: /opt/hermes/skills → builtin, /opt/data/skills → local (owner- or
-- agent-created), hub-installed skills carry their registry marker.

create table public.personal_persona_state (
  runtime_id uuid primary key references public.runtime_instances(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  soul_content text check (soul_content is null or length(soul_content) <= 65536),
  soul_updated_at timestamptz,
  synced_at timestamptz not null default now()
);

alter table public.personal_persona_state enable row level security;

-- SOUL.md is the owner's private persona file: unlike the channel mirrors this
-- is readable by the runtime owner only, not by every org member.
create policy "owners read their persona state"
on public.personal_persona_state
for select to authenticated
using (
  exists (
    select 1 from public.runtime_instances as instance
    where instance.id = personal_persona_state.runtime_id
      and instance.user_id = (select auth.uid())
      and instance.workspace_mode = 'personal'
  )
);

create policy "assigned workers read persona state"
on public.personal_persona_state
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.personal_persona_state from public, anon, authenticated;
grant select (
  runtime_id, organization_id, soul_content, soul_updated_at, synced_at
) on public.personal_persona_state to authenticated;

create or replace function public.sync_personal_persona(
  target_runtime_id uuid,
  target_soul text,
  target_updated_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_soul is not null and length(target_soul) > 65536 then
    raise check_violation using message = 'SOUL.md content is too large to mirror.';
  end if;

  select instance.organization_id into target_organization_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  insert into public.personal_persona_state (
    runtime_id, organization_id, soul_content, soul_updated_at, synced_at
  )
  values (target_runtime_id, target_organization_id, target_soul, target_updated_at, now())
  on conflict (runtime_id) do update set
    soul_content = excluded.soul_content,
    soul_updated_at = excluded.soul_updated_at,
    synced_at = now();
end;
$$;

revoke all on function public.sync_personal_persona(uuid, text, timestamptz) from public, anon;
grant execute on function public.sync_personal_persona(uuid, text, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------

create table public.personal_skills_mirror (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  name text not null check (length(name) between 1 and 128),
  description text check (description is null or length(description) <= 400),
  category text check (category is null or length(category) <= 64),
  source text not null check (source in ('builtin', 'hub', 'local')),
  enabled boolean not null default true,
  synced_at timestamptz not null default now(),
  unique (runtime_id, name)
);

create index personal_skills_mirror_runtime_idx
  on public.personal_skills_mirror (runtime_id, source, name);

alter table public.personal_skills_mirror enable row level security;

create policy "owners read skills for their runtime"
on public.personal_skills_mirror
for select to authenticated
using (
  (select private.is_org_member(organization_id))
  and exists (
    select 1 from public.runtime_instances as instance
    where instance.id = personal_skills_mirror.runtime_id
  )
);

create policy "assigned workers read skills mirror"
on public.personal_skills_mirror
for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

revoke all on public.personal_skills_mirror from public, anon, authenticated;
grant select (
  id, organization_id, runtime_id, name, description, category, source,
  enabled, synced_at
) on public.personal_skills_mirror to authenticated;

create or replace function public.sync_personal_skills(
  target_runtime_id uuid,
  target_skills jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_organization_id uuid;
  seen_names text[];
  written integer;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if jsonb_typeof(target_skills) <> 'array' then
    raise check_violation using message = 'Skills must be a JSON array.';
  end if;
  if jsonb_array_length(target_skills) > 1000 then
    raise check_violation using message = 'Too many skills in one sync.';
  end if;

  select instance.organization_id into target_organization_id
  from public.runtime_instances as instance
  where instance.id = target_runtime_id;
  if target_organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Unknown runtime.';
  end if;

  with incoming as (
    select
      entry->>'name'                              as name,
      nullif(entry->>'description', '')           as description,
      nullif(entry->>'category', '')              as category,
      entry->>'source'                            as source,
      coalesce((entry->>'enabled')::boolean, true) as enabled
    from jsonb_array_elements(target_skills) as entry
  ), written_rows as (
    insert into public.personal_skills_mirror (
      organization_id, runtime_id, name, description, category, source, enabled, synced_at
    )
    select
      target_organization_id, target_runtime_id, left(incoming.name, 128),
      left(incoming.description, 400), left(incoming.category, 64),
      incoming.source, incoming.enabled, now()
    from incoming
    where incoming.name is not null
      and incoming.source in ('builtin', 'hub', 'local')
    on conflict (runtime_id, name) do update set
      description = excluded.description,
      category = excluded.category,
      source = excluded.source,
      enabled = excluded.enabled,
      synced_at = now()
    returning name
  )
  select array_agg(name), count(*)::integer into seen_names, written from written_rows;

  delete from public.personal_skills_mirror
  where runtime_id = target_runtime_id
    and name <> all(coalesce(seen_names, array[]::text[]));

  return coalesce(written, 0);
end;
$$;

revoke all on function public.sync_personal_skills(uuid, jsonb) from public, anon;
grant execute on function public.sync_personal_skills(uuid, jsonb) to authenticated;
