-- Company Base freshness surfacing.
--
-- The worker re-snapshots ${HERMES_RUNTIME_ROOT}/company-base/hawala-current
-- after every brain release lands (plus a daily safety net) and records the
-- outcome here so /company-settings can show "Snapshot 2h ago · Healthy"
-- without the Hub ever SSHing anywhere. One row per organization per check
-- kind, upserted through a definer RPC gated on the worker actually serving
-- the runtime — the worker holds no direct grants on the table.

create table public.company_runtime_health (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  check_kind text not null check (check_kind = 'company_base'),
  refreshed_at timestamptz not null default now(),
  file_count integer not null default 0 check (file_count >= 0),
  manifest_sha text check (manifest_sha is null or manifest_sha ~ '^[0-9a-f]{64}$'),
  detail jsonb not null default '{}'::jsonb check (pg_column_size(detail) <= 8192),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, check_kind)
);

alter table public.company_runtime_health enable row level security;

-- The freshness card lives on /company-settings, which is operator-only; the
-- read policy matches the page's capability check rather than membership.role.
create policy "company operators view runtime health"
on public.company_runtime_health
for select to authenticated
using ((select private.can_manage_company_brain(organization_id)));

revoke all on public.company_runtime_health from public, anon, authenticated;
grant select on public.company_runtime_health to authenticated;

create or replace function public.record_company_base_refresh(
  target_runtime_id uuid,
  target_file_count integer,
  target_manifest_sha text,
  target_detail jsonb default '{}'::jsonb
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
  if target_file_count is null or target_file_count < 0 or target_file_count > 1000000 then
    raise check_violation using message = 'Invalid company base file count.';
  end if;
  if target_manifest_sha is not null and target_manifest_sha !~ '^[0-9a-f]{64}$' then
    raise check_violation using message = 'Invalid company base manifest digest.';
  end if;
  if pg_column_size(coalesce(target_detail, '{}'::jsonb)) > 8192 then
    raise check_violation using message = 'Company base detail is too large.';
  end if;

  select organization_id into owner
  from public.runtime_instances where id = target_runtime_id;
  if owner.organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Runtime has no organization.';
  end if;

  insert into public.company_runtime_health as row (
    organization_id, runtime_id, check_kind, refreshed_at,
    file_count, manifest_sha, detail, updated_at
  ) values (
    owner.organization_id, target_runtime_id, 'company_base', now(),
    target_file_count, target_manifest_sha, coalesce(target_detail, '{}'::jsonb), now()
  )
  on conflict (organization_id, check_kind) do update set
    runtime_id = excluded.runtime_id,
    refreshed_at = now(),
    file_count = excluded.file_count,
    manifest_sha = excluded.manifest_sha,
    detail = excluded.detail,
    updated_at = now()
  returning row.id into recorded_id;
  return recorded_id;
end;
$$;

revoke all on function public.record_company_base_refresh(uuid, integer, text, jsonb) from public, anon;
grant execute on function public.record_company_base_refresh(uuid, integer, text, jsonb) to authenticated;
