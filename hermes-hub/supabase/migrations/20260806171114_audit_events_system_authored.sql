-- Audit events must be system-authored.
--
-- 20260806024713 granted `insert on public.audit_events` to `authenticated` and
-- added a policy accepting any row where `actor_type = 'user'` and
-- `actor_id = auth.uid()`. The policy constrains the *actor* but never the
-- *subject*, the *event type*, the *object*, or the *metadata* — so any Company
-- Brain operator could hand-author arbitrary audit rows about any colleague in
-- their organization. An audit trail a privileged user can write by hand is not
-- evidence, which is the only reason the table exists.
--
-- Every other audit write in the schema already happens inside a
-- `security definer` function (privacy break-glass, company integration job
-- transitions, browser profile/session, computer enrollment). The sole caller
-- that depended on the direct grant was `public.propose_company_brain_config`,
-- which runs `security invoker`. Recreating it as `security definer` — it already
-- checks `private.can_manage_company_brain()` before touching anything and scopes
-- every statement to the checked organization — lets the grant go away entirely.

create or replace function public.propose_company_brain_config(
  target_organization_id uuid,
  target_config jsonb,
  target_change_summary text default ''
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_revision bigint;
  revision_id uuid;
  shared_runtime_id uuid;
begin
  if not (select private.can_manage_company_brain(target_organization_id)) then
    raise insufficient_privilege using message = 'Company Brain operator access is required.';
  end if;
  if jsonb_typeof(target_config) <> 'object'
    or octet_length(target_config::text) > 65536 then
    raise check_violation using message = 'Company Brain configuration is invalid.';
  end if;
  if length(trim(target_change_summary)) > 240 then
    raise check_violation using message = 'Configuration summary is too long.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(target_organization_id::text, 0));

  select shared.runtime_id into shared_runtime_id
  from public.organization_runtime_instances as shared
  where shared.organization_id = target_organization_id
    and shared.workspace_mode = 'company';
  if shared_runtime_id is null then
    raise object_not_in_prerequisite_state using message = 'Company Brain runtime is not ready.';
  end if;

  select coalesce(max(revision), 0) + 1 into next_revision
  from public.company_brain_config_revisions
  where organization_id = target_organization_id;

  insert into public.company_brain_config_revisions (
    organization_id,
    revision,
    config,
    status,
    change_summary,
    created_by
  ) values (
    target_organization_id,
    next_revision,
    target_config,
    'queued',
    trim(target_change_summary),
    (select auth.uid())
  ) returning id into revision_id;

  insert into public.company_config_jobs (
    organization_id,
    runtime_id,
    revision_id,
    operation,
    request,
    created_by
  ) values (
    target_organization_id,
    shared_runtime_id,
    revision_id,
    'apply',
    jsonb_build_object('schema_version', 1, 'config', target_config),
    (select auth.uid())
  );

  insert into public.audit_events (
    organization_id,
    subject_user_id,
    actor_type,
    actor_id,
    event_type,
    object_type,
    object_id,
    metadata
  ) values (
    target_organization_id,
    (select auth.uid()),
    'user',
    (select auth.uid())::text,
    'company_brain.config.proposed',
    'company_brain_config_revision',
    revision_id::text,
    jsonb_build_object('revision', next_revision)
  );

  return revision_id;
end;
$$;

revoke all on function public.propose_company_brain_config(uuid, jsonb, text)
  from public, anon;
grant execute on function public.propose_company_brain_config(uuid, jsonb, text)
  to authenticated;

-- With the last invoker-side writer gone, close the table.
drop policy if exists "company operators append configuration audit events"
  on public.audit_events;
revoke insert on public.audit_events from authenticated;
