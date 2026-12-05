create table public.company_learning_candidates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  submitted_by uuid not null references auth.users(id) on delete cascade,
  source_runtime_id uuid not null references public.runtime_instances(id) on delete restrict,
  source_workspace_mode text not null check (source_workspace_mode in ('company', 'personal')),
  source_session_id text not null check (length(source_session_id) between 1 and 160),
  title text not null check (length(title) between 1 and 160),
  summary text not null check (length(summary) between 1 and 1000),
  sanitized_content text not null check (length(sanitized_content) between 1 and 20000),
  redaction_summary jsonb not null default '{}'::jsonb,
  sensitive_data_detected boolean not null default false,
  status text not null default 'submitted'
    check (status in ('submitted', 'needs_changes', 'approved', 'rejected', 'published')),
  review_note text check (review_note is null or length(review_note) <= 2000),
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.company_learning_reviews (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  candidate_id uuid not null references public.company_learning_candidates(id) on delete cascade,
  actor_user_id uuid not null references auth.users(id) on delete restrict,
  from_status text,
  to_status text not null,
  note text check (note is null or length(note) <= 2000),
  created_at timestamptz not null default now()
);

create table public.company_brain_releases (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  version integer not null check (version > 0),
  status text not null default 'draft'
    check (status in ('draft', 'shadow', 'approved', 'active', 'failed', 'retired')),
  title text not null check (length(title) between 1 and 160),
  release_notes text not null default '' check (length(release_notes) <= 4000),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  manifest jsonb not null default '{}'::jsonb,
  created_by uuid not null references auth.users(id) on delete restrict,
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  activated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, version),
  unique (organization_id, content_hash)
);

create unique index company_brain_one_active_release_idx
  on public.company_brain_releases (organization_id)
  where status = 'active';

create table public.company_brain_release_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  release_id uuid not null references public.company_brain_releases(id) on delete cascade,
  candidate_id uuid not null references public.company_learning_candidates(id) on delete restrict,
  item_kind text not null check (item_kind in ('instruction', 'knowledge', 'workflow', 'example')),
  title text not null check (length(title) between 1 and 160),
  content text not null check (length(content) between 1 and 20000),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  unique (release_id, candidate_id),
  unique (release_id, content_hash)
);

create table public.company_shadow_evaluations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  release_id uuid not null references public.company_brain_releases(id) on delete cascade,
  suite_version text not null check (length(suite_version) between 1 and 80),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'passed', 'failed', 'cancelled')),
  baseline_release_id uuid references public.company_brain_releases(id) on delete set null,
  metrics jsonb not null default '{}'::jsonb,
  report jsonb not null default '{}'::jsonb,
  started_at timestamptz,
  completed_at timestamptz,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now()
);

create index company_learning_inbox_idx
  on public.company_learning_candidates (organization_id, status, created_at desc);
create index company_learning_submitter_idx
  on public.company_learning_candidates (submitted_by, created_at desc);
create index company_learning_reviews_candidate_idx
  on public.company_learning_reviews (candidate_id, created_at);
create index company_brain_releases_status_idx
  on public.company_brain_releases (organization_id, status, version desc);
create index company_shadow_evaluations_release_idx
  on public.company_shadow_evaluations (release_id, created_at desc);

alter table public.company_learning_candidates enable row level security;
alter table public.company_learning_reviews enable row level security;
alter table public.company_brain_releases enable row level security;
alter table public.company_brain_release_items enable row level security;
alter table public.company_shadow_evaluations enable row level security;

create policy "employees submit learning candidates" on public.company_learning_candidates
for insert to authenticated
with check (
  submitted_by = (select auth.uid())
  and status = 'submitted'
  and (select private.is_org_member(organization_id))
  and exists (
    select 1
    from public.runtime_instances as runtime
    where runtime.id = source_runtime_id
      and runtime.organization_id = company_learning_candidates.organization_id
      and runtime.user_id = (select auth.uid())
      and runtime.workspace_mode = source_workspace_mode
  )
);

create policy "submitters and admins view learning candidates" on public.company_learning_candidates
for select to authenticated
using (
  submitted_by = (select auth.uid())
  or (select private.is_org_admin(organization_id))
);

create policy "admins review learning candidates" on public.company_learning_candidates
for update to authenticated
using ((select private.is_org_admin(organization_id)))
with check ((select private.is_org_admin(organization_id)));

create policy "submitters and admins view learning reviews" on public.company_learning_reviews
for select to authenticated
using (
  (select private.is_org_admin(organization_id))
  or exists (
    select 1 from public.company_learning_candidates as candidate
    where candidate.id = candidate_id
      and candidate.submitted_by = (select auth.uid())
  )
);

create policy "admins append learning reviews" on public.company_learning_reviews
for insert to authenticated
with check (
  actor_user_id = (select auth.uid())
  and (select private.is_org_admin(organization_id))
);

create policy "members view active brain releases" on public.company_brain_releases
for select to authenticated
using (
  (status = 'active' and (select private.is_org_member(organization_id)))
  or (select private.is_org_admin(organization_id))
);

create policy "admins create brain releases" on public.company_brain_releases
for insert to authenticated
with check (
  created_by = (select auth.uid())
  and (select private.is_org_admin(organization_id))
);

create policy "admins update brain releases" on public.company_brain_releases
for update to authenticated
using ((select private.is_org_admin(organization_id)))
with check ((select private.is_org_admin(organization_id)));

create policy "members view released brain items" on public.company_brain_release_items
for select to authenticated
using (
  exists (
    select 1 from public.company_brain_releases as release
    where release.id = release_id
      and release.organization_id = company_brain_release_items.organization_id
      and (
        (release.status = 'active' and (select private.is_org_member(release.organization_id)))
        or (select private.is_org_admin(release.organization_id))
      )
  )
);

create policy "admins create brain items" on public.company_brain_release_items
for insert to authenticated
with check ((select private.is_org_admin(organization_id)));

create policy "admins manage shadow evaluations" on public.company_shadow_evaluations
for all to authenticated
using ((select private.is_org_admin(organization_id)))
with check (
  created_by = (select auth.uid())
  and (select private.is_org_admin(organization_id))
);

revoke all on public.company_learning_candidates from public, anon, authenticated;
revoke all on public.company_learning_reviews from public, anon, authenticated;
revoke all on public.company_brain_releases from public, anon, authenticated;
revoke all on public.company_brain_release_items from public, anon, authenticated;
revoke all on public.company_shadow_evaluations from public, anon, authenticated;

grant select on public.company_learning_candidates to authenticated;
grant insert (
  organization_id, submitted_by, source_runtime_id, source_workspace_mode,
  source_session_id, title, summary, sanitized_content, redaction_summary,
  sensitive_data_detected
) on public.company_learning_candidates to authenticated;
grant update (status, review_note, reviewed_by, reviewed_at, updated_at)
  on public.company_learning_candidates to authenticated;
grant select, insert on public.company_learning_reviews to authenticated;
grant select, insert on public.company_brain_releases to authenticated;
grant update (status, release_notes, manifest, approved_by, approved_at, activated_at, updated_at)
  on public.company_brain_releases to authenticated;
grant select, insert on public.company_brain_release_items to authenticated;
grant select, insert, update on public.company_shadow_evaluations to authenticated;

grant select (runtime_id, enabled) on public.runtime_workspace_access to authenticated;
