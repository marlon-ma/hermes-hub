-- Runtime usage insights: the vendored runtime already computes a full usage
-- report from its own state.db (agent/insights.py — sessions, tokens, tools,
-- per-model split). The worker runs that engine read-only inside each
-- container once a day and lands aggregate rows here. Aggregates only: turn
-- and token counts, a bounded top-tools list, a bounded per-model breakdown —
-- never message content, session titles, or per-session detail.
--
-- Privacy: personal assistants report usage only to their owners. Owner rows
-- are owner-readable; the admin org rollup (definer RPC below) reads the
-- shared company runtime ONLY and never touches personal rows.

create table public.runtime_usage_daily (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  -- Null for the shared company runtime.
  user_id uuid references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  workspace_mode text not null check (workspace_mode in ('company', 'personal')),
  day date not null,
  turns integer not null default 0 check (turns between 0 and 10000000),
  sessions integer not null default 0 check (sessions between 0 and 1000000),
  tokens_in bigint not null default 0 check (tokens_in >= 0),
  tokens_out bigint not null default 0 check (tokens_out >= 0),
  -- Null when the runtime's catalog has no price for the models used.
  est_cost_usd numeric(12, 4) check (est_cost_usd is null or est_cost_usd >= 0),
  -- 'included' = subscription-billed (e.g. Codex) — the estimate is $0 by
  -- design and the UI footnotes it rather than showing a scary zero.
  cost_status text check (cost_status is null or cost_status in ('estimated', 'included', 'unknown')),
  -- Trailing-30-day snapshots, stored on the most recent row only:
  -- [{"name": text, "count": int}] / [{"model": text, "tokens": int, "share": float}].
  top_tools jsonb check (top_tools is null or jsonb_array_length(top_tools) <= 16),
  model_breakdown jsonb check (model_breakdown is null or jsonb_array_length(model_breakdown) <= 16),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runtime_id, day)
);

create index runtime_usage_daily_owner_idx
  on public.runtime_usage_daily (user_id, day desc);

create index runtime_usage_daily_org_idx
  on public.runtime_usage_daily (organization_id, day desc);

alter table public.runtime_usage_daily enable row level security;

create policy "owners view their runtime usage"
on public.runtime_usage_daily
for select to authenticated
using (user_id = (select auth.uid()));

revoke all on public.runtime_usage_daily from public, anon, authenticated;
grant select on public.runtime_usage_daily to authenticated;

-- Worker write path: absolute totals for one runtime-day, recomputed from the
-- runtime's own state.db, so the upsert is idempotent. Owner resolution is
-- server-side; snapshot columns are bounded.
create or replace function public.upsert_runtime_usage_daily(
  target_runtime_id uuid,
  target_day date,
  target_turns integer,
  target_sessions integer,
  target_tokens_in bigint,
  target_tokens_out bigint,
  target_est_cost_usd numeric,
  target_cost_status text,
  target_top_tools jsonb,
  target_model_breakdown jsonb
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
  if target_day is null
     or target_day > (now() at time zone 'utc')::date
     or target_day < (now() at time zone 'utc')::date - 60
     or target_turns is null or target_turns not between 0 and 10000000
     or target_sessions is null or target_sessions not between 0 and 1000000
     or target_tokens_in is null or target_tokens_in < 0
     or target_tokens_out is null or target_tokens_out < 0
     or (target_est_cost_usd is not null and target_est_cost_usd < 0)
     or (target_cost_status is not null
         and target_cost_status not in ('estimated', 'included', 'unknown'))
     or (target_top_tools is not null
         and (jsonb_typeof(target_top_tools) <> 'array'
              or jsonb_array_length(target_top_tools) > 16))
     or (target_model_breakdown is not null
         and (jsonb_typeof(target_model_breakdown) <> 'array'
              or jsonb_array_length(target_model_breakdown) > 16)) then
    raise check_violation using message = 'Invalid runtime usage report.';
  end if;

  select runtime.organization_id, runtime.user_id, runtime.workspace_mode into owner
  from public.runtime_instances as runtime where runtime.id = target_runtime_id;
  if owner.organization_id is null then
    raise object_not_in_prerequisite_state using message = 'Runtime has no organization.';
  end if;

  insert into public.runtime_usage_daily as row (
    organization_id, user_id, runtime_id, workspace_mode, day, turns, sessions,
    tokens_in, tokens_out, est_cost_usd, cost_status, top_tools,
    model_breakdown, updated_at
  ) values (
    owner.organization_id, owner.user_id, target_runtime_id, owner.workspace_mode,
    target_day, target_turns, target_sessions, target_tokens_in, target_tokens_out,
    target_est_cost_usd, target_cost_status, target_top_tools,
    target_model_breakdown, now()
  )
  on conflict (runtime_id, day) do update set
    turns = excluded.turns,
    sessions = excluded.sessions,
    tokens_in = excluded.tokens_in,
    tokens_out = excluded.tokens_out,
    est_cost_usd = excluded.est_cost_usd,
    cost_status = excluded.cost_status,
    -- The trailing-30d snapshots ride the latest report; older days keep
    -- theirs only until the next report clears them (null overwrites).
    top_tools = excluded.top_tools,
    model_breakdown = excluded.model_breakdown,
    updated_at = now();
end;
$$;

revoke all on function public.upsert_runtime_usage_daily(uuid, date, integer, integer, bigint, bigint, numeric, text, jsonb, jsonb) from public, anon;
grant execute on function public.upsert_runtime_usage_daily(uuid, date, integer, integer, bigint, bigint, numeric, text, jsonb, jsonb) to authenticated;

-- Admin org rollup: the shared company runtime's daily activity plus its
-- trailing-30d snapshots. Personal runtimes are excluded by construction —
-- "Personal assistants report usage only to their owners."
create or replace function public.runtime_usage_org_rollup()
returns table (
  day date,
  turns bigint,
  sessions bigint,
  tokens_in bigint,
  tokens_out bigint,
  est_cost_usd numeric,
  cost_status text,
  top_tools jsonb,
  model_breakdown jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  org uuid;
begin
  select membership.organization_id into org
  from public.memberships as membership
  where membership.user_id = (select auth.uid()) and membership.status = 'active'
  limit 1;
  if org is null or not (select private.is_org_admin(org)) then
    raise insufficient_privilege using message = 'Workspace admin access is required.';
  end if;

  return query
  select report.day, report.turns::bigint, report.sessions::bigint,
         report.tokens_in, report.tokens_out, report.est_cost_usd,
         report.cost_status, report.top_tools, report.model_breakdown
  from public.runtime_usage_daily as report
  where report.organization_id = org
    and report.workspace_mode = 'company'
    and report.day >= (now() at time zone 'utc')::date - 30
  order by report.day;
end;
$$;

revoke all on function public.runtime_usage_org_rollup() from public, anon;
grant execute on function public.runtime_usage_org_rollup() to authenticated;
