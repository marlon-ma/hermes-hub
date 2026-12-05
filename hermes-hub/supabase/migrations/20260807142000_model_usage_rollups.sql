-- Model spend meter: hourly aggregates of the gateway's droplet-local usage
-- ledger. Aggregates only — token counts, request counts, estimated cost —
-- never content or titles; that privacy boundary is the point of rolling up
-- on the droplet and shipping sums. All writes go through a definer RPC gated
-- on the worker actually serving the runtime (same shape as
-- personal_connection_health); reads are owner-scoped rows plus two definer
-- summaries (org totals for members, per-member spend for admins — spend is
-- the company's money, so admins may see who it was spent on, but never what
-- it was spent saying).

create table public.model_usage_rollups (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  -- Null for the shared company runtime (organization-owned, no single owner).
  user_id uuid references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  day date not null,
  provider text not null check (provider ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
  -- Null when no call that day carried a parseable model name.
  model text check (model is null or length(model) between 1 and 128),
  -- 'personal' marks bring-your-own-key traffic (once the personal broker
  -- exists); those rows are excluded from every company total.
  source text not null default 'company' check (source in ('company', 'personal')),
  requests integer not null default 0 check (requests >= 0),
  prompt_tokens bigint check (prompt_tokens is null or prompt_tokens >= 0),
  completion_tokens bigint check (completion_tokens is null or completion_tokens >= 0),
  -- Calls whose usage block could not be parsed: counted, tokens null,
  -- rendered as '~' approximations in the UI.
  unmetered_requests integer not null default 0 check (unmetered_requests >= 0),
  -- Null when the static price map has no entry for the model.
  est_cost_usd numeric(12, 4) check (est_cost_usd is null or est_cost_usd >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The worker recomputes absolute day totals from the ledger and upserts, so
-- the rollup is idempotent and crash-safe. Model is nullable, so the upsert
-- key coalesces it.
create unique index model_usage_rollups_upsert_key
  on public.model_usage_rollups (runtime_id, day, provider, coalesce(model, ''), source);

create index model_usage_rollups_owner_idx
  on public.model_usage_rollups (user_id, day desc);

create index model_usage_rollups_org_idx
  on public.model_usage_rollups (organization_id, day desc);

alter table public.model_usage_rollups enable row level security;

create policy "owners view their model usage"
on public.model_usage_rollups
for select to authenticated
using (user_id = (select auth.uid()));

-- The shared company runtime belongs to everyone in the org; its aggregate
-- spend rows are org-readable directly.
create policy "members view company runtime usage"
on public.model_usage_rollups
for select to authenticated
using (user_id is null and (select private.is_org_member(organization_id)));

revoke all on public.model_usage_rollups from public, anon, authenticated;
grant select on public.model_usage_rollups to authenticated;

-- Worker write path: absolute totals for one (runtime, day, provider, model,
-- source) cell. Owner and organization are resolved server-side so the worker
-- can never mis-attribute a row.
create or replace function public.record_model_usage_rollup(
  target_runtime_id uuid,
  target_day date,
  target_provider text,
  target_model text,
  target_source text,
  target_requests integer,
  target_prompt_tokens bigint,
  target_completion_tokens bigint,
  target_unmetered_requests integer,
  target_est_cost_usd numeric
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner record;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_source not in ('company', 'personal')
     or target_provider !~ '^[a-z0-9][a-z0-9_-]{0,31}$'
     or (target_model is not null and length(target_model) not between 1 and 128)
     or target_requests is null or target_requests < 0 or target_requests > 10000000
     or target_unmetered_requests is null
     or target_unmetered_requests < 0
     or target_unmetered_requests > target_requests
     or (target_prompt_tokens is not null and target_prompt_tokens < 0)
     or (target_completion_tokens is not null and target_completion_tokens < 0)
     or (target_est_cost_usd is not null and target_est_cost_usd < 0)
     or target_day is null
     or target_day > (now() at time zone 'utc')::date
     or target_day < (now() at time zone 'utc')::date - 60 then
    raise check_violation using message = 'Invalid model usage rollup.';
  end if;

  select runtime.organization_id, runtime.user_id, runtime.workspace_mode into owner
  from public.runtime_instances as runtime where runtime.id = target_runtime_id;
  if owner.organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Runtime has no organization.';
  end if;

  insert into public.model_usage_rollups as row (
    organization_id, user_id, runtime_id, workspace_mode, day, provider, model,
    source, requests, prompt_tokens, completion_tokens, unmetered_requests,
    est_cost_usd, updated_at
  ) values (
    owner.organization_id, owner.user_id, target_runtime_id, owner.workspace_mode,
    target_day, target_provider, target_model, target_source, target_requests,
    target_prompt_tokens, target_completion_tokens, target_unmetered_requests,
    target_est_cost_usd, now()
  )
  on conflict (runtime_id, day, provider, coalesce(model, ''), source) do update set
    requests = excluded.requests,
    prompt_tokens = excluded.prompt_tokens,
    completion_tokens = excluded.completion_tokens,
    unmetered_requests = excluded.unmetered_requests,
    est_cost_usd = excluded.est_cost_usd,
    updated_at = now();
end;
$$;

revoke all on function public.record_model_usage_rollup(uuid, date, text, text, text, integer, bigint, bigint, integer, numeric) from public, anon;
grant execute on function public.record_model_usage_rollup(uuid, date, text, text, text, integer, bigint, bigint, integer, numeric) to authenticated;

-- Month-to-date company spend for the caller's org: totals plus the top model.
-- Includes company-paid personal-runtime traffic (the company pays for every
-- token through the gateway) but only as sums; excludes source='personal'
-- (bring-your-own-key) entirely. Any member may ask — it is the bill they all
-- share, not anyone's content.
create or replace function public.model_usage_company_summary()
returns table (
  requests bigint,
  prompt_tokens bigint,
  completion_tokens bigint,
  unmetered_requests bigint,
  est_cost_usd numeric,
  priced_requests bigint,
  top_model text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  org uuid;
  month_start date := date_trunc('month', now() at time zone 'utc')::date;
begin
  select membership.organization_id into org
  from public.memberships as membership
  where membership.user_id = (select auth.uid()) and membership.status = 'active'
  limit 1;
  if org is null or not (select private.is_org_member(org)) then
    raise insufficient_privilege using message = 'Workspace membership is required.';
  end if;

  return query
  select
    coalesce(sum(rollup.requests), 0)::bigint,
    sum(rollup.prompt_tokens)::bigint,
    sum(rollup.completion_tokens)::bigint,
    coalesce(sum(rollup.unmetered_requests), 0)::bigint,
    sum(rollup.est_cost_usd),
    coalesce(sum(rollup.requests) filter (where rollup.est_cost_usd is not null), 0)::bigint,
    (
      select inner_rollup.model
      from public.model_usage_rollups as inner_rollup
      where inner_rollup.organization_id = org
        and inner_rollup.source = 'company'
        and inner_rollup.day >= month_start
        and inner_rollup.model is not null
      group by inner_rollup.model
      order by sum(inner_rollup.requests) desc
      limit 1
    )
  from public.model_usage_rollups as rollup
  where rollup.organization_id = org
    and rollup.source = 'company'
    and rollup.day >= month_start;
end;
$$;

revoke all on function public.model_usage_company_summary() from public, anon;
grant execute on function public.model_usage_company_summary() to authenticated;

-- Month-to-date spend per member, admins only. A null member_id row is the
-- shared company runtime. Spend figures only — no models, no tools, no
-- content; personal (BYO-key) traffic never appears here.
create or replace function public.model_usage_member_breakdown()
returns table (
  member_id uuid,
  requests bigint,
  est_cost_usd numeric,
  unmetered_requests bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  org uuid;
  month_start date := date_trunc('month', now() at time zone 'utc')::date;
begin
  select membership.organization_id into org
  from public.memberships as membership
  where membership.user_id = (select auth.uid()) and membership.status = 'active'
  limit 1;
  if org is null or not (select private.is_org_admin(org)) then
    raise insufficient_privilege using message = 'Workspace admin access is required.';
  end if;

  return query
  select
    rollup.user_id,
    coalesce(sum(rollup.requests), 0)::bigint,
    sum(rollup.est_cost_usd),
    coalesce(sum(rollup.unmetered_requests), 0)::bigint
  from public.model_usage_rollups as rollup
  where rollup.organization_id = org
    and rollup.source = 'company'
    and rollup.day >= month_start
  group by rollup.user_id
  order by sum(rollup.est_cost_usd) desc nulls last;
end;
$$;

revoke all on function public.model_usage_member_breakdown() from public, anon;
grant execute on function public.model_usage_member_breakdown() to authenticated;
