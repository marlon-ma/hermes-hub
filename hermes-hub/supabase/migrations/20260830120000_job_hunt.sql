-- Job Hunt: the autonomous application pipeline's control plane and ledger.
--
-- One person's job hunt is six stages — discover, dedupe, score, tailor,
-- apply, follow up — driven daily by the Runtime Worker inside the owner's
-- personal container. These tables are the control plane (what to look for,
-- what to answer, whether to send) and the ledger (what was found, what was
-- sent, what came back).
--
-- Trust domain: personal, throughout. Every table carries the owner's
-- `runtime_id`, assigned by trigger from the caller's own ready personal
-- runtime, so `private.runtime_worker_serves_runtime` scopes the worker side
-- exactly like personal_import_jobs and runtime_connection_jobs.
--
-- Who may write what:
--   * the owner writes configuration (profile, sources) and may withdraw an
--     application or annotate it; nothing else;
--   * the serving worker writes the ledger (postings, applications, events)
--     and drives runs;
--   * job_hunt_events is append-only for everyone — no update or delete grant
--     is issued on it at all. The evidence trail for an application that was
--     actually sent must not be rewritable.
--
-- Nothing here holds a credential. Provider tokens live in Composio, the
-- browser profile lives with the browser worker, and the resume files live on
-- the host staging volume — this schema stores text, scores, and pointers.

-- ---------------------------------------------------------------------------
-- Shared helpers.

-- Resolve the caller's own ready personal runtime and pin the row to it. The
-- same rule as private.assign_personal_import_runtime, shared by every table
-- here so one runtime lookup governs the whole feature.
create or replace function private.assign_job_hunt_runtime()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  resolved_runtime_id uuid;
begin
  -- Two callers insert here. The owner supplies no runtime and has it
  -- resolved for them; the serving Runtime Worker supplies one (it is queueing
  -- the daily run on the owner's behalf) and only has to prove the runtime is
  -- one it serves and that it belongs to the named owner.
  if new.user_id <> (select auth.uid()) then
    if new.runtime_id is null
      or not (select private.runtime_worker_serves_runtime(new.runtime_id))
      or not exists (
        select 1 from public.runtime_instances
        where id = new.runtime_id
          and user_id = new.user_id
          and organization_id = new.organization_id
          and workspace_mode = 'personal'
      )
    then
      raise insufficient_privilege using message = 'Job Hunt rows must belong to the current user.';
    end if;
    return new;
  end if;

  select access.runtime_id into resolved_runtime_id
  from public.runtime_workspace_access as access
  join public.runtime_instances as runtime on runtime.id = access.runtime_id
  where access.organization_id = new.organization_id
    and access.user_id = new.user_id
    and access.workspace_mode = 'personal'
    and access.enabled
    and runtime.workspace_mode = 'personal'
    and runtime.user_id = new.user_id
    and runtime.status = 'ready';

  if resolved_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Your Personal Saad is not ready.';
  end if;

  new.runtime_id := resolved_runtime_id;
  return new;
end;
$$;

revoke all on function private.assign_job_hunt_runtime() from public, anon, authenticated;

-- Identity columns are immutable on every Job Hunt row, and updated_at is
-- always the server's clock rather than whatever the caller sent.
create or replace function private.touch_job_hunt_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id is distinct from new.runtime_id
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Job Hunt row identity is immutable.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.touch_job_hunt_row() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- job_hunt_profiles: one row per person — the base resume, what they are
-- looking for, the standard ATS answers, and the autonomy dial.

create table public.job_hunt_profiles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  -- The resume as markdown. The uploaded PDF/DOCX stays on the host staging
  -- volume; this is the parsed text every tailoring pass starts from.
  base_resume_markdown text check (base_resume_markdown is null or char_length(base_resume_markdown) <= 200000),
  base_resume_filename text check (base_resume_filename is null or char_length(base_resume_filename) <= 255),
  base_resume_updated_at timestamptz,
  full_name text check (full_name is null or char_length(full_name) <= 200),
  contact_email text check (contact_email is null or char_length(contact_email) <= 320),
  contact_phone text check (contact_phone is null or char_length(contact_phone) <= 60),
  -- {"titles": [], "locations": [], "remote": "any|remote|onsite",
  --  "seniority": [], "min_base_comp": 0, "keywords": [], "exclude_companies": []}
  criteria jsonb not null default '{}'::jsonb check (jsonb_typeof(criteria) = 'object'),
  -- The standard ATS questions, answered once. Sensitive demographic fields
  -- (EEO, veteran status, disability) default to declining to answer and the
  -- pipeline never fills one that is absent here.
  answer_bank jsonb not null default '{}'::jsonb check (jsonb_typeof(answer_bank) = 'object'),
  -- Autonomy. auto_apply is the kill switch: off means the pipeline still
  -- discovers, scores, and tailors, but stops at 'ready' and sends nothing.
  auto_apply boolean not null default false,
  score_threshold integer not null default 70 check (score_threshold between 0 and 100),
  daily_cap integer not null default 10 check (daily_cap between 0 and 50),
  follow_up_after_days integer not null default 7 check (follow_up_after_days between 1 and 60),
  max_follow_ups integer not null default 2 check (max_follow_ups between 0 and 5),
  cover_letter_notes text check (cover_letter_notes is null or char_length(cover_letter_notes) <= 8000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id),
  check (octet_length(criteria::text) <= 20000),
  check (octet_length(answer_bank::text) <= 40000)
);

comment on table public.job_hunt_profiles is
  'One person''s job-hunt configuration: base resume text, search criteria, ATS answer bank, and the autonomy dial. No credentials.';
comment on column public.job_hunt_profiles.auto_apply is
  'The kill switch. False means discover/score/tailor still run but nothing is ever submitted.';

create trigger assign_job_hunt_profile_runtime
before insert on public.job_hunt_profiles
for each row execute function private.assign_job_hunt_runtime();

create trigger touch_job_hunt_profile
before update on public.job_hunt_profiles
for each row execute function private.touch_job_hunt_row();

-- ---------------------------------------------------------------------------
-- job_hunt_sources: the company watchlist. Each row is one public ATS job
-- board — the only places this pipeline ever looks.

create table public.job_hunt_sources (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  ats_vendor text not null
    check (ats_vendor in ('greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable')),
  -- The board identifier in that vendor's public API, e.g. 'stripe'.
  board_slug text not null check (board_slug ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'),
  company_name text check (company_name is null or char_length(company_name) <= 200),
  enabled boolean not null default true,
  last_checked_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, ats_vendor, board_slug)
);

comment on table public.job_hunt_sources is
  'Per-owner watchlist of public ATS job boards. Discovery reads these vendors'' documented public JSON APIs only — no logged-in scraping.';

create index job_hunt_sources_owner_idx on public.job_hunt_sources (user_id, enabled);

create trigger assign_job_hunt_source_runtime
before insert on public.job_hunt_sources
for each row execute function private.assign_job_hunt_runtime();

create trigger touch_job_hunt_source
before update on public.job_hunt_sources
for each row execute function private.touch_job_hunt_row();

-- ---------------------------------------------------------------------------
-- job_hunt_postings: what discovery found. Worker-written.

create table public.job_hunt_postings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  source_id uuid references public.job_hunt_sources(id) on delete set null,
  ats_vendor text not null
    check (ats_vendor in ('greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable', 'other')),
  external_id text check (external_id is null or char_length(external_id) <= 200),
  url text not null check (char_length(url) between 1 and 2000),
  -- sha256 of the normalized URL. The dedupe key: one posting, one row.
  url_hash text not null check (url_hash ~ '^[0-9a-f]{64}$'),
  apply_url text check (apply_url is null or char_length(apply_url) <= 2000),
  apply_email text check (apply_email is null or char_length(apply_email) <= 320),
  company text not null check (char_length(company) between 1 and 200),
  title text not null check (char_length(title) between 1 and 300),
  location text check (location is null or char_length(location) <= 200),
  compensation text check (compensation is null or char_length(compensation) <= 200),
  jd_text text check (jd_text is null or char_length(jd_text) <= 120000),
  posted_at timestamptz,
  discovered_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, url_hash)
);

comment on table public.job_hunt_postings is
  'Job postings discovered from the owner''s watchlist. Deduplicated per owner on url_hash.';

create index job_hunt_postings_owner_idx on public.job_hunt_postings (user_id, discovered_at desc);
create index job_hunt_postings_runtime_idx on public.job_hunt_postings (runtime_id, discovered_at desc);

create trigger touch_job_hunt_posting
before update on public.job_hunt_postings
for each row execute function private.touch_job_hunt_row();

-- ---------------------------------------------------------------------------
-- job_hunt_applications: one row per posting the pipeline considered, from
-- first score through whatever the company eventually said.

create table public.job_hunt_applications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  posting_id uuid not null references public.job_hunt_postings(id) on delete cascade,
  status text not null default 'discovered' check (status in (
    -- pipeline stages
    'discovered', 'scored', 'skipped', 'tailoring', 'ready', 'applying',
    'applied', 'failed',
    -- what the company said afterwards
    'acknowledged', 'screening', 'interview', 'offer', 'rejected',
    -- what the owner said
    'withdrawn'
  )),
  match_score integer check (match_score is null or match_score between 0 and 100),
  score_rationale text check (score_rationale is null or char_length(score_rationale) <= 8000),
  skip_reason text check (skip_reason is null or char_length(skip_reason) <= 500),
  tailored_resume_markdown text
    check (tailored_resume_markdown is null or char_length(tailored_resume_markdown) <= 200000),
  cover_letter text check (cover_letter is null or char_length(cover_letter) <= 40000),
  applied_at timestamptz,
  applied_via text check (applied_via is null or applied_via in ('ats_form', 'email')),
  -- Pointers to proof that a submission happened: the confirmation screenshot
  -- path on the host, the Gmail message/thread id, the browser session id.
  evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object'),
  error text check (error is null or char_length(error) <= 2000),
  follow_up_at timestamptz,
  follow_up_count integer not null default 0 check (follow_up_count >= 0),
  last_reply_at timestamptz,
  owner_note text check (owner_note is null or char_length(owner_note) <= 4000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, posting_id),
  check (octet_length(evidence::text) <= 8000)
);

comment on table public.job_hunt_applications is
  'One row per posting considered. `evidence` points at proof of submission; it never holds a credential.';

create index job_hunt_applications_owner_idx
  on public.job_hunt_applications (user_id, status, updated_at desc);
create index job_hunt_applications_queue_idx
  on public.job_hunt_applications (runtime_id, status, created_at)
  where status in ('discovered', 'scored', 'tailoring', 'ready', 'applying');
create index job_hunt_applications_follow_up_idx
  on public.job_hunt_applications (runtime_id, follow_up_at)
  where follow_up_at is not null;

-- The owner's own writes are narrow: withdraw a card, or annotate it. Every
-- other column belongs to the pipeline.
create or replace function private.enforce_job_hunt_application_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id is distinct from new.runtime_id
    or old.posting_id <> new.posting_id
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Application identity is immutable.';
  end if;

  if (select private.runtime_worker_serves_runtime(old.runtime_id)) then
    new.updated_at := now();
    return new;
  end if;

  if (select auth.uid()) = old.user_id then
    -- Withdrawing is one-way and terminal; an applied row keeps its evidence.
    if new.status is distinct from old.status and new.status <> 'withdrawn' then
      raise insufficient_privilege using message = 'You can withdraw an application, not move it through the pipeline.';
    end if;
    new.match_score := old.match_score;
    new.score_rationale := old.score_rationale;
    new.skip_reason := old.skip_reason;
    new.tailored_resume_markdown := old.tailored_resume_markdown;
    new.cover_letter := old.cover_letter;
    new.applied_at := old.applied_at;
    new.applied_via := old.applied_via;
    new.evidence := old.evidence;
    new.error := old.error;
    new.follow_up_count := old.follow_up_count;
    new.last_reply_at := old.last_reply_at;
    new.updated_at := now();
    return new;
  end if;

  raise insufficient_privilege using message = 'Invalid application update.';
end;
$$;

revoke all on function private.enforce_job_hunt_application_update()
  from public, anon, authenticated;

create trigger enforce_job_hunt_application_update
before update on public.job_hunt_applications
for each row execute function private.enforce_job_hunt_application_update();

-- ---------------------------------------------------------------------------
-- job_hunt_events: append-only trail. No update or delete grant is issued.

create table public.job_hunt_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  application_id uuid references public.job_hunt_applications(id) on delete cascade,
  run_id uuid,
  kind text not null check (char_length(kind) between 1 and 60),
  summary text not null check (char_length(summary) between 1 and 2000),
  detail jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  created_at timestamptz not null default now(),
  check (octet_length(detail::text) <= 8000)
);

comment on table public.job_hunt_events is
  'Append-only record of what the pipeline did. Never updated or deleted: it is the evidence trail for submissions the owner did not individually approve.';

create index job_hunt_events_application_idx
  on public.job_hunt_events (application_id, created_at desc);
create index job_hunt_events_owner_idx
  on public.job_hunt_events (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- job_hunt_runs: the worker queue. Same lifecycle shape as
-- personal_import_jobs — the owner inserts, the serving worker claims and
-- drives, progress is mirrored out of the container.

create table public.job_hunt_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  runtime_id uuid references public.runtime_instances(id) on delete restrict,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  trigger text not null default 'manual' check (trigger in ('manual', 'scheduled')),
  -- A dry run does everything except send: it discovers, scores, and tailors,
  -- then leaves applications at 'ready'.
  dry_run boolean not null default false,
  stage text check (stage is null or stage in (
    'discover', 'score', 'tailor', 'apply', 'follow_up', 'finished'
  )),
  counts jsonb not null default '{}'::jsonb check (jsonb_typeof(counts) = 'object'),
  progress jsonb not null default '{}'::jsonb check (jsonb_typeof(progress) = 'object'),
  error text check (error is null or char_length(error) <= 2000),
  claimed_by uuid references public.runtime_workers(user_id) on delete set null,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (octet_length(counts::text) <= 8000),
  check (octet_length(progress::text) <= 20000)
);

comment on table public.job_hunt_runs is
  'One pass of the six-stage pipeline. The Hub inserts; the serving Runtime Worker claims and drives it, mirroring progress out of the container.';

create index job_hunt_runs_owner_idx on public.job_hunt_runs (user_id, created_at desc);
create index job_hunt_runs_worker_queue_idx
  on public.job_hunt_runs (runtime_id, status, created_at)
  where status in ('queued', 'running');

create trigger assign_job_hunt_run_runtime
before insert on public.job_hunt_runs
for each row execute function private.assign_job_hunt_runtime();

-- The owner may cancel a run they started; the worker drives everything else.
create or replace function private.enforce_job_hunt_run_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.organization_id <> new.organization_id
    or old.user_id <> new.user_id
    or old.runtime_id is distinct from new.runtime_id
    or old.dry_run <> new.dry_run
    or old.created_at <> new.created_at then
    raise insufficient_privilege using message = 'Run identity is immutable.';
  end if;

  if (select private.runtime_worker_serves_runtime(old.runtime_id)) then
    if new.claimed_by is not null and new.claimed_by is distinct from (select auth.uid()) then
      raise insufficient_privilege using message = 'A Runtime Worker can only claim a run for itself.';
    end if;
  elsif (select auth.uid()) = old.user_id then
    if old.status not in ('queued', 'running') or new.status <> 'cancelled' then
      raise insufficient_privilege using message = 'You can cancel a run in flight, nothing else.';
    end if;
    new.counts := old.counts;
    new.progress := old.progress;
    new.stage := old.stage;
  else
    raise insufficient_privilege using message = 'Invalid run update.';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.enforce_job_hunt_run_transition()
  from public, anon, authenticated;

create trigger enforce_job_hunt_run_transition
before update on public.job_hunt_runs
for each row execute function private.enforce_job_hunt_run_transition();

-- ---------------------------------------------------------------------------
-- Row level security.

alter table public.job_hunt_profiles enable row level security;
alter table public.job_hunt_sources enable row level security;
alter table public.job_hunt_postings enable row level security;
alter table public.job_hunt_applications enable row level security;
alter table public.job_hunt_events enable row level security;
alter table public.job_hunt_runs enable row level security;

-- Owner-owned configuration: full CRUD for the owner, read for the worker.
create policy "owners manage their job hunt profile"
on public.job_hunt_profiles for all to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)))
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "workers read served job hunt profiles"
on public.job_hunt_profiles for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "owners manage their job hunt sources"
on public.job_hunt_sources for all to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)))
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "workers read served job hunt sources"
on public.job_hunt_sources for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers write served job hunt sources"
on public.job_hunt_sources for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

-- Worker-written ledger: the owner reads.
create policy "owners read their postings"
on public.job_hunt_postings for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "workers write served postings"
on public.job_hunt_postings for all to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "owners read their applications"
on public.job_hunt_applications for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "owners withdraw or annotate their applications"
on public.job_hunt_applications for update to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)))
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "workers write served applications"
on public.job_hunt_applications for all to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "owners read their job hunt events"
on public.job_hunt_events for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "workers append served job hunt events"
on public.job_hunt_events for insert to authenticated
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers read served job hunt events"
on public.job_hunt_events for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "owners create their job hunt runs"
on public.job_hunt_runs for insert to authenticated
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

-- The daily pass is queued by the worker, not by anyone opening the Hub, so
-- the worker needs its own narrow insert. The trigger above is what proves the
-- runtime it names is one it serves and belongs to that owner.
create policy "workers queue scheduled job hunt runs"
on public.job_hunt_runs for insert to authenticated
with check (
  (select private.runtime_worker_serves_runtime(runtime_id))
  and trigger = 'scheduled'
);

create policy "owners read their job hunt runs"
on public.job_hunt_runs for select to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "owners cancel their job hunt runs"
on public.job_hunt_runs for update to authenticated
using (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)))
with check (user_id = (select auth.uid()) and (select private.is_org_member(organization_id)));

create policy "workers view assigned job hunt runs"
on public.job_hunt_runs for select to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)));

create policy "workers claim and drive assigned job hunt runs"
on public.job_hunt_runs for update to authenticated
using ((select private.runtime_worker_serves_runtime(runtime_id)))
with check ((select private.runtime_worker_serves_runtime(runtime_id)));

-- ---------------------------------------------------------------------------
-- The one profile column the worker writes.
--
-- Converting an uploaded PDF or DOCX into resume text needs tools that live in
-- the personal container, so the worker does it and has to store the result.
-- Column-level grants cannot separate the worker from the owner here — both
-- are `authenticated` — so instead of widening the profile table's update
-- policy, this is the single field it can set, through a definer function that
-- proves it serves the runtime.

create or replace function public.set_job_hunt_resume_text(
  target_runtime_id uuid,
  target_user_id uuid,
  resume_markdown text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if resume_markdown is null or char_length(resume_markdown) not between 1 and 200000 then
    raise check_violation using message = 'Resume text is empty or too large.';
  end if;

  update public.job_hunt_profiles
  set base_resume_markdown = resume_markdown,
      updated_at = now()
  where user_id = target_user_id
    and runtime_id = target_runtime_id;
end;
$$;

revoke all on function public.set_job_hunt_resume_text(uuid, uuid, text) from public, anon;
grant execute on function public.set_job_hunt_resume_text(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Column grants. `runtime_id` is never insertable: the trigger assigns it.

revoke all on public.job_hunt_profiles from public, anon, authenticated;
grant select on public.job_hunt_profiles to authenticated;
grant insert (
  id, organization_id, user_id, base_resume_markdown, base_resume_filename,
  base_resume_updated_at, full_name, contact_email, contact_phone, criteria,
  answer_bank, auto_apply, score_threshold, daily_cap, follow_up_after_days,
  max_follow_ups, cover_letter_notes
) on public.job_hunt_profiles to authenticated;
grant update (
  base_resume_markdown, base_resume_filename, base_resume_updated_at, full_name,
  contact_email, contact_phone, criteria, answer_bank, auto_apply,
  score_threshold, daily_cap, follow_up_after_days, max_follow_ups,
  cover_letter_notes, updated_at
) on public.job_hunt_profiles to authenticated;
grant delete on public.job_hunt_profiles to authenticated;

revoke all on public.job_hunt_sources from public, anon, authenticated;
grant select on public.job_hunt_sources to authenticated;
grant insert (
  id, organization_id, user_id, ats_vendor, board_slug, company_name, enabled
) on public.job_hunt_sources to authenticated;
grant update (
  ats_vendor, board_slug, company_name, enabled, last_checked_at, last_error, updated_at
) on public.job_hunt_sources to authenticated;
grant delete on public.job_hunt_sources to authenticated;

revoke all on public.job_hunt_postings from public, anon, authenticated;
grant select, insert, update, delete on public.job_hunt_postings to authenticated;

revoke all on public.job_hunt_applications from public, anon, authenticated;
grant select, insert, delete on public.job_hunt_applications to authenticated;
grant update (
  status, match_score, score_rationale, skip_reason, tailored_resume_markdown,
  cover_letter, applied_at, applied_via, evidence, error, follow_up_at,
  follow_up_count, last_reply_at, owner_note, updated_at
) on public.job_hunt_applications to authenticated;

-- Append-only: select and insert, never update or delete.
revoke all on public.job_hunt_events from public, anon, authenticated;
grant select, insert on public.job_hunt_events to authenticated;

revoke all on public.job_hunt_runs from public, anon, authenticated;
grant select on public.job_hunt_runs to authenticated;
grant insert (
  id, organization_id, user_id, runtime_id, trigger, dry_run
) on public.job_hunt_runs to authenticated;
grant update (
  status, stage, counts, progress, error, claimed_by, claimed_at,
  lease_expires_at, started_at, finished_at, updated_at
) on public.job_hunt_runs to authenticated;
