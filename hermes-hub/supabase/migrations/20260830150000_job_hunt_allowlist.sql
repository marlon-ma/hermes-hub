-- Job Hunt is open to named accounts only, for now.
--
-- The feature applies to jobs in someone's name without asking each time, so
-- it is rolled out one person at a time rather than to everyone with a login.
-- The gate is an allowlist table rather than a role, because "who is trying
-- this" is not a permission level and will change person by person; adding
-- someone is one INSERT, not a migration.
--
-- The Hub gates the tab and its routes as well, but that is presentation. This
-- is the boundary: without a row here, a person cannot create a Job Hunt
-- profile, a watchlist, or a run even by talking to PostgREST directly.

create table public.job_hunt_allowlist (
  email text primary key check (char_length(email) between 3 and 320),
  note text check (note is null or char_length(note) <= 200),
  created_at timestamptz not null default now()
);

comment on table public.job_hunt_allowlist is
  'Accounts allowed to use Job Hunt while it rolls out. Matched case-insensitively against auth.users.email.';

create unique index job_hunt_allowlist_email_lower_idx
  on public.job_hunt_allowlist (lower(email));

insert into public.job_hunt_allowlist (email, note)
values ('user@example.com', 'First user during rollout');

-- The caller's own address. A policy expression runs as the querying role, and
-- `authenticated` has no grant on auth.users, so reading it has to go through
-- a definer function rather than an inline subquery.
create or replace function private.caller_email()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select lower(email) from auth.users where id = (select auth.uid());
$$;

revoke all on function private.caller_email() from public, anon;
grant execute on function private.caller_email() to authenticated;

-- Reads auth.users rather than trusting a JWT claim, so removing an address
-- takes effect on the next statement instead of the next token.
create or replace function private.job_hunt_enabled()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.job_hunt_allowlist as allowed
    where lower(allowed.email) = (select private.caller_email())
  );
$$;

revoke all on function private.job_hunt_enabled() from public, anon;
grant execute on function private.job_hunt_enabled() to authenticated;

-- A person may see whether they themselves are on the list — that is what the
-- Hub asks to decide whether to render the tab. Nobody can read the roster.
alter table public.job_hunt_allowlist enable row level security;

create policy "callers see only their own allowlist row"
on public.job_hunt_allowlist for select to authenticated
using (lower(email) = (select private.caller_email()));

revoke all on public.job_hunt_allowlist from public, anon, authenticated;
grant select (email) on public.job_hunt_allowlist to authenticated;

-- ---------------------------------------------------------------------------
-- Re-issue the owner-side policies with the gate folded in.
--
-- Only the owner policies change. The Runtime Worker's policies are untouched:
-- it serves whatever rows exist, and after this no row can come into existence
-- for an account that is not on the list.

drop policy "owners manage their job hunt profile" on public.job_hunt_profiles;
create policy "owners manage their job hunt profile"
on public.job_hunt_profiles for all to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
  and (select private.job_hunt_enabled())
)
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
  and (select private.job_hunt_enabled())
);

drop policy "owners manage their job hunt sources" on public.job_hunt_sources;
create policy "owners manage their job hunt sources"
on public.job_hunt_sources for all to authenticated
using (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
  and (select private.job_hunt_enabled())
)
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
  and (select private.job_hunt_enabled())
);

drop policy "owners create their job hunt runs" on public.job_hunt_runs;
create policy "owners create their job hunt runs"
on public.job_hunt_runs for insert to authenticated
with check (
  user_id = (select auth.uid())
  and (select private.is_org_member(organization_id))
  and (select private.job_hunt_enabled())
);

-- The ledger's read policies (postings, applications, events, runs) are left
-- alone on purpose. Taking someone off the list stops new work — no profile
-- edits, no watchlist changes, no runs — but they keep seeing what was already
-- sent in their name. Losing the record of your own applications is not what
-- "turn the feature off" should mean.
--
-- Config reads do go with the gate, because the profile and watchlist policies
-- are FOR ALL. That is the right trade: those are settings for a feature the
-- account no longer has, and the resume text can be re-uploaded, while an
-- application that already went out cannot be un-sent.
