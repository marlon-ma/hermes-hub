-- Native swarm creation uses the existing command queue; native cards own progress.
alter table public.runtime_agent_task_ops add column swarm_spec jsonb;
alter table public.runtime_agent_task_ops add column request_key uuid;
alter table public.runtime_agent_task_ops add column request_digest text check(request_digest is null or request_digest ~ '^[0-9a-f]{64}$');
grant select (swarm_spec,request_key,request_digest) on public.runtime_agent_task_ops to authenticated;
alter table public.runtime_agent_task_ops drop constraint runtime_agent_task_ops_op_check;
alter table public.runtime_agent_task_ops add constraint runtime_agent_task_ops_op_check check(op in ('create','comment','unblock','archive','specify','reassign','complete','block','promote','schedule','reclaim','delete','request-review','request-changes','reopen-review','swarm'));
alter table public.runtime_agent_task_ops drop constraint task_op_shape;
alter table public.runtime_agent_task_ops add constraint task_op_shape check (
 (op='create' and swarm_spec is null and ((title is not null and target_task_id is null)
   or (status in ('done','failed') and title is null)))
 or (op='swarm' and title is null and target_task_id is null and request_key is not null and request_digest is not null
   and (swarm_spec is not null or status in ('done','failed')))
 or (op not in ('create','swarm') and target_task_id is not null and title is null and swarm_spec is null)
);
create unique index runtime_task_request_key on public.runtime_agent_task_ops(runtime_id,board,requested_by,request_key) where request_key is not null;

-- Instructions remain transient. Retain only a digest for payload-equivalent
-- retries once the worker marks the command done or failed.
create function private.scrub_finished_native_swarm() returns trigger
language plpgsql set search_path='' as $$
declare digest text;
begin
 if new.op='swarm' then
  if new.swarm_spec is not null then
   digest:=encode(sha256(convert_to(new.swarm_spec::text,'UTF8')),'hex');
   if tg_op='UPDATE' and old.request_digest is not null and old.request_digest<>digest then
    raise check_violation using message='A queued swarm request cannot change.';
   end if;
   new.request_digest:=digest;
  elsif tg_op='UPDATE' then
   new.request_digest:=old.request_digest;
  end if;
  if new.status in ('done','failed') then new.swarm_spec:=null; end if;
 end if;
 return new;
end; $$;
create trigger scrub_finished_native_swarm before insert or update on public.runtime_agent_task_ops
 for each row execute function private.scrub_finished_native_swarm();

create function private.native_swarm_profile(target_runtime_id uuid,target_installation_id uuid)
returns text language plpgsql security definer set search_path='' as $$
declare selected_profile text;
begin
 select installation.profile into selected_profile from public.agent_installations installation
 join public.runtime_instances runtime on runtime.id=installation.runtime_id
 where installation.id=target_installation_id and installation.runtime_id=target_runtime_id and installation.status='active'
 and installation.profile<>'default' and installation.organization_id=runtime.organization_id
 and (runtime.workspace_mode<>'personal' or installation.owner_user_id=runtime.user_id)
 and private.can_run_agent_definition(installation.agent_definition_id);
 if not found or not private.can_control_runtime_profile_routines(target_runtime_id,selected_profile) then
  raise insufficient_privilege using message='This Agent cannot execute on this runtime.';
 end if;
 return selected_profile;
end; $$;
revoke all on function private.native_swarm_profile(uuid,uuid) from public,anon,authenticated;

create function public.enqueue_native_swarm(
 target_runtime_id uuid,target_board text,target_goal text,target_workers jsonb,
 target_verifier uuid,target_synthesizer uuid,target_request_id uuid
) returns uuid language plpgsql security definer set search_path='' as $$
declare
 access_row public.runtime_workspace_access%rowtype;
 worker jsonb;
 workers jsonb := '[]'::jsonb;
 spec jsonb;
 prior public.runtime_agent_task_ops%rowtype;
 queued_id uuid;
 worker_title text;
begin
 select * into access_row from public.runtime_workspace_access
 where runtime_id=target_runtime_id and user_id=auth.uid() and enabled limit 1;
 if not found then raise insufficient_privilege using message='Runtime access required.'; end if;
 if target_board is null or target_board !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
   or target_request_id is null or coalesce(length(trim(target_goal)),0) not between 1 and 4000
   or jsonb_typeof(target_workers) is distinct from 'array' then
  raise invalid_parameter_value using message='Provide a board, goal, workers and request identifier.';
 end if;
 if jsonb_array_length(target_workers) not between 1 and 8 then
  raise invalid_parameter_value using message='Choose one to eight workers.';
 end if;
 for worker in select value from jsonb_array_elements(target_workers) loop
  worker_title := worker->>'title';
  if jsonb_typeof(worker) is distinct from 'object' or jsonb_typeof(worker->'title') is distinct from 'string'
    or coalesce(length(trim(worker_title)),0) not between 1 and 300 or worker_title ~ E'[:\\r\\n]'
    or jsonb_typeof(worker->'installation_id') is distinct from 'string' then
   raise invalid_parameter_value using message='Each worker needs an Agent and a one-line task without a colon.';
  end if;
  workers := workers || jsonb_build_array(jsonb_build_object('installation_id',worker->>'installation_id',
    'profile',private.native_swarm_profile(target_runtime_id,(worker->>'installation_id')::uuid),'title',trim(worker_title)));
 end loop;
 spec := jsonb_build_object('title',trim(target_goal),'workers',workers,
  'verifier',private.native_swarm_profile(target_runtime_id,target_verifier),
  'synthesizer',private.native_swarm_profile(target_runtime_id,target_synthesizer),
  'verifier_installation_id',target_verifier,'synthesizer_installation_id',target_synthesizer,
  'idempotency_key',target_request_id::text);
 -- Serialize retries for this exact request before testing payload identity.
 perform pg_advisory_xact_lock(hashtextextended(target_runtime_id::text||':'||target_board||':'||auth.uid()::text||':'||target_request_id::text,0));
 select * into prior from public.runtime_agent_task_ops where runtime_id=target_runtime_id
  and board=target_board and requested_by=auth.uid() and request_key=target_request_id;
 if found then
  if prior.op<>'swarm' or prior.request_digest is distinct from encode(sha256(convert_to(spec::text,'UTF8')),'hex') then
   raise invalid_parameter_value using message='Request identifier was already used for a different swarm.';
  end if;
  return prior.id;
 end if;
 if (select count(*) from public.runtime_agent_task_ops where runtime_id=target_runtime_id and status='queued')>=50 then
  raise check_violation using message='Too many pending task actions on this runtime.';
 end if;
 insert into public.runtime_agent_task_ops(organization_id,runtime_id,board,requested_by,op,swarm_spec,request_key)
 values(access_row.organization_id,target_runtime_id,target_board,auth.uid(),'swarm',spec,target_request_id)
 returning id into queued_id;
 return queued_id;
end; $$;
revoke all on function public.enqueue_native_swarm(uuid,text,text,jsonb,uuid,uuid,uuid) from public,anon;
grant execute on function public.enqueue_native_swarm(uuid,text,text,jsonb,uuid,uuid,uuid) to authenticated;
