-- Identity only. Native deletion must not erase access to retained output.
create table public.runtime_cron_sources (
  runtime_id uuid not null references public.runtime_instances(id) on delete cascade,
  profile text not null check (profile ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  job_id text not null check (job_id ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'),
  first_seen_at timestamptz not null default now(),
  primary key (runtime_id, profile, job_id)
);
alter table public.runtime_cron_sources enable row level security;
create policy "authorized profile reads retained sources" on public.runtime_cron_sources
for select to authenticated using (private.can_read_runtime_profile_routines(runtime_id, profile));
revoke all on public.runtime_cron_sources from public, anon, authenticated;
grant select on public.runtime_cron_sources to authenticated;

create function private.retain_native_cron_source() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.runtime_cron_sources(runtime_id,profile,job_id)
  values (new.runtime_id,new.profile,new.routine_id) on conflict do nothing;
  -- A named native home is evidence of executor identity; a skill name is not.
  if new.profile <> 'default' and new.routine_id ~ '^[0-9a-f]{6,64}$' then
    insert into public.agent_cron_provenance
      (installation_id,runtime_id,organization_id,owner_user_id,profile,job_id,job_name,evidence)
    select installation.id,runtime.id,runtime.organization_id,runtime.user_id,
      new.profile,new.routine_id,left(new.name,200),'Registered native profile Cron store'
    from public.agent_installations installation
    join public.runtime_instances runtime on runtime.id = installation.runtime_id
    where runtime.id = new.runtime_id and runtime.workspace_mode = 'personal'
      and installation.organization_id = runtime.organization_id
      and installation.owner_user_id = runtime.user_id
      and installation.profile = new.profile and installation.status = 'active'
      and private.runtime_routine_profile_registered(runtime.id,new.profile)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function private.retain_native_cron_source() from public, anon, authenticated;
create trigger retain_native_cron_source after insert or update on public.runtime_agent_routines
for each row execute function private.retain_native_cron_source();
-- Fire the same exact-source validation for existing rows.
update public.runtime_agent_routines set profile = profile;
insert into public.runtime_cron_sources(runtime_id,profile,job_id)
select runtime_id,profile,job_id from public.agent_cron_provenance on conflict do nothing;
