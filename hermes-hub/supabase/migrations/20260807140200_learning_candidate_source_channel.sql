-- Bootstrap the Brain: machine-drafted candidates in the Learning Inbox.
--
-- Candidates gain a source channel so the review console can label
-- machine-drafted rows honestly. The human insert policy is untouched (and
-- source_channel is deliberately NOT added to the authenticated insert grant,
-- so a browser client cannot claim to be the miner); the worker path goes
-- through one definer RPC that pins submitted_by to the operator who requested
-- the mining job — RLS keeps recording a real human as the accountable party.

alter table public.company_learning_candidates
  add column source_channel text not null default 'dialog'
  check (source_channel in ('dialog', 'bootstrap', 'slack_flag'));

create or replace function public.insert_bootstrap_learning_candidate(
  target_job_id uuid,
  target_title text,
  target_summary text,
  target_content text,
  target_replacements integer default 0
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  job record;
  cap integer;
  drafted integer;
  inserted_id uuid;
begin
  select id, organization_id, runtime_id, operation, request, created_by
  into job
  from public.company_config_jobs where id = target_job_id;
  if job.id is null then
    raise object_not_in_prerequisite_state using message = 'Mining job not found.';
  end if;
  if not (select private.runtime_worker_serves_org(job.organization_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that organization.';
  end if;
  -- 'test' keeps brain_bootstrap inside the existing operation check
  -- constraint and correctly signals no-config-mutation.
  if job.operation <> 'test' or job.request->>'kind' <> 'brain_bootstrap' then
    raise object_not_in_prerequisite_state using message = 'Job is not a mining job.';
  end if;
  if target_title is null or length(target_title) not between 1 and 160
     or target_summary is null or length(target_summary) not between 1 and 1000
     or target_content is null or length(target_content) not between 1 and 20000
     or coalesce(target_replacements, 0) not between 0 and 10000 then
    raise check_violation using message = 'Invalid bootstrap candidate.';
  end if;

  -- Hard cap enforced here, not just prompt-side: runaway generation stops at
  -- the requested ceiling no matter how many draft files appear.
  cap := least(greatest(coalesce((job.request->>'max_candidates')::integer, 25), 1), 50);
  select count(*) into drafted
  from public.company_learning_candidates
  where organization_id = job.organization_id
    and source_channel = 'bootstrap'
    and redaction_summary->>'bootstrap_job' = target_job_id::text;
  if drafted >= cap then
    raise object_not_in_prerequisite_state using message = 'Mining cap reached for this job.';
  end if;

  -- Duplicate drafts (vs anything already in the inbox) are skipped, counted
  -- by the caller as skipped_duplicates. NULL means "skipped", not an error.
  if exists (
    select 1 from public.company_learning_candidates
    where organization_id = job.organization_id
      and sanitized_content = target_content
  ) then
    return null;
  end if;

  insert into public.company_learning_candidates (
    organization_id, submitted_by, source_runtime_id, source_workspace_mode,
    source_session_id, title, summary, sanitized_content, redaction_summary,
    sensitive_data_detected, status, source_channel
  ) values (
    job.organization_id,
    job.created_by,
    job.runtime_id,
    'company',
    'bootstrap_' || target_job_id::text,
    target_title,
    target_summary,
    target_content,
    jsonb_build_object(
      'automatic_replacements', coalesce(target_replacements, 0),
      'credit', false,
      'bootstrap_job', target_job_id::text
    ),
    coalesce(target_replacements, 0) > 0,
    'submitted',
    'bootstrap'
  )
  returning id into inserted_id;
  return inserted_id;
end;
$$;

revoke all on function public.insert_bootstrap_learning_candidate(uuid, text, text, text, integer) from public, anon;
grant execute on function public.insert_bootstrap_learning_candidate(uuid, text, text, text, integer) to authenticated;
