-- Hub owns description text; native profile files are confirmed projections.
alter table public.agent_definitions add column description_revision bigint not null default 0;
create function private.bump_agent_description_revision() returns trigger language plpgsql set search_path='' as $$
begin
 if new.description is distinct from old.description then new.description_revision:=old.description_revision+1; end if;
 return new;
end; $$;
create trigger agent_description_revision before update of description on public.agent_definitions
 for each row execute function private.bump_agent_description_revision();
create table public.agent_description_projections(
 installation_id uuid primary key references public.agent_installations(id) on delete cascade,
 runtime_id uuid not null, profile text not null,
 revision bigint not null, description_hash text not null,
 status text not null check(status in ('synced','conflict')),
 native_revision bigint, checked_at timestamptz not null default now()
);
alter table public.agent_description_projections enable row level security;
revoke all on public.agent_description_projections from public,anon,authenticated;

create function public.list_runtime_description_projections(target_runtime_id uuid)
returns table(installation_id uuid,profile text,display_name text,slug text,description text,status text,
 description_revision bigint,description_hash text,native_revision bigint)
language plpgsql security definer set search_path='' as $$
begin
 if not private.runtime_worker_serves_runtime(target_runtime_id) then
  raise insufficient_privilege using message='This worker does not serve that runtime.';
 end if;
 return query select i.id,i.profile,i.display_name,d.slug,d.description,i.status,d.description_revision,
 encode(sha256(convert_to(coalesce(d.description,''),'UTF8')),'hex'),
 case when p.revision=d.description_revision and p.status='conflict' then -1::bigint
 when p.revision=d.description_revision then p.native_revision else null end
 from public.agent_installations i join public.agent_definitions d on d.id=i.agent_definition_id
 join public.runtime_instances r on r.id=i.runtime_id
 left join public.agent_description_projections p on p.installation_id=i.id and p.runtime_id=i.runtime_id and p.profile=i.profile
 where i.runtime_id=target_runtime_id and i.profile<>'default' and i.status in ('active','paused','needs_auth')
 and i.organization_id=r.organization_id and d.organization_id=r.organization_id
 and (r.workspace_mode<>'personal' or (i.owner_user_id=r.user_id and d.owner_user_id=r.user_id))
 and (not private.is_job_hunt_agent_definition(d.id) or private.job_hunt_runtime_allowed(r.id));
end; $$;

create function public.ack_runtime_description_projection(target_runtime_id uuid,target_installation_id uuid,
 target_profile text,target_revision bigint,target_hash text,target_status text,target_native_revision bigint)
returns boolean language plpgsql security definer set search_path='' as $$
declare current_revision bigint; current_hash text;
begin
 if not private.runtime_worker_serves_runtime(target_runtime_id) then
  raise insufficient_privilege using message='This worker does not serve that runtime.';
 end if;
 if target_status is null or target_status not in ('synced','conflict') or target_native_revision is null or target_native_revision<0 then
  raise invalid_parameter_value using message='Invalid projection acknowledgement.';
 end if;
 select d.description_revision,encode(sha256(convert_to(coalesce(d.description,''),'UTF8')),'hex')
 into current_revision,current_hash from public.agent_installations i
 join public.agent_definitions d on d.id=i.agent_definition_id
 join public.runtime_instances r on r.id=i.runtime_id
 where i.id=target_installation_id and i.runtime_id=target_runtime_id and i.profile=target_profile
 and i.status in ('active','paused','needs_auth')
 and i.organization_id=r.organization_id and d.organization_id=r.organization_id
 and (r.workspace_mode<>'personal' or (i.owner_user_id=r.user_id and d.owner_user_id=r.user_id))
 and (not private.is_job_hunt_agent_definition(d.id) or private.job_hunt_runtime_allowed(r.id)) for share of i,d;
 if not found or current_revision is distinct from target_revision or current_hash is distinct from target_hash then return false; end if;
 insert into public.agent_description_projections(installation_id,runtime_id,profile,revision,description_hash,status,native_revision)
 values(target_installation_id,target_runtime_id,target_profile,target_revision,target_hash,target_status,target_native_revision)
 on conflict(installation_id) do update set runtime_id=excluded.runtime_id,profile=excluded.profile,revision=excluded.revision,description_hash=excluded.description_hash,
 status=excluded.status,native_revision=excluded.native_revision,checked_at=now()
 where agent_description_projections.revision<=excluded.revision
 and not (agent_description_projections.status='conflict' and agent_description_projections.revision=excluded.revision
   and agent_description_projections.runtime_id=excluded.runtime_id and agent_description_projections.profile=excluded.profile)
 and (agent_description_projections.runtime_id<>excluded.runtime_id or agent_description_projections.profile<>excluded.profile
      or agent_description_projections.native_revision is null or agent_description_projections.native_revision<=excluded.native_revision);
 return found;
end; $$;

create function public.get_agent_description_projection(target_definition_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare sources jsonb; current_description text; current_revision bigint;
begin
 if not private.can_view_agent_definition(target_definition_id) then raise insufficient_privilege using message='Agent not found.'; end if;
 select description,description_revision into current_description,current_revision from public.agent_definitions where id=target_definition_id for share;
 select coalesce(jsonb_agg(jsonb_build_object('installation_id',i.id,'profile',i.profile,
 'status',case when p.revision=d.description_revision and p.description_hash=encode(sha256(convert_to(coalesce(d.description,''),'UTF8')),'hex') then p.status else 'pending' end,
 'checked_at',p.checked_at)),'[]'::jsonb) into sources
 from public.agent_installations i join public.agent_definitions d on d.id=i.agent_definition_id
 join public.runtime_instances r on r.id=i.runtime_id
 left join public.agent_description_projections p on p.installation_id=i.id and p.runtime_id=i.runtime_id and p.profile=i.profile
 where i.agent_definition_id=target_definition_id and i.profile<>'default' and i.status in ('active','paused','needs_auth')
 and i.organization_id=r.organization_id and d.organization_id=r.organization_id
 and (r.workspace_mode<>'personal' or (i.owner_user_id=r.user_id and d.owner_user_id=r.user_id))
 and (not private.is_job_hunt_agent_definition(d.id) or private.job_hunt_runtime_allowed(r.id))
 and (i.owner_user_id=auth.uid() or private.can_read_runtime_profile_routines(i.runtime_id,i.profile));
 return jsonb_build_object('description',current_description,'revision',current_revision,
 'description_hash',encode(sha256(convert_to(coalesce(current_description,''),'UTF8')),'hex'),'sources',sources,'status',case
 when exists(select 1 from jsonb_array_elements(sources) s where s->>'status'='conflict') then 'conflict'
 when jsonb_array_length(sources)>0 and not exists(select 1 from jsonb_array_elements(sources) s where s->>'status'<>'synced') then 'synced'
 else 'pending' end);
end; $$;
revoke all on function public.list_runtime_description_projections(uuid) from public,anon;
revoke all on function public.ack_runtime_description_projection(uuid,uuid,text,bigint,text,text,bigint) from public,anon;
revoke all on function public.get_agent_description_projection(uuid) from public,anon;
grant execute on function public.list_runtime_description_projections(uuid),public.ack_runtime_description_projection(uuid,uuid,text,bigint,text,text,bigint),public.get_agent_description_projection(uuid) to authenticated;
