-- The gateway's reviewed Composio actions use policy-catalog approvalAction
-- names, whereas the original RPC accepted only the three legacy Google names.
-- Keep this catalog tuple list aligned with lib/composio/policy-catalog.json;
-- approval-registration.integration.test.ts runs every approval entry against
-- this SQL. Unknown tools use the gateway's exact composio.<toolkit>.<tool>
-- fallback and still require approval plus broker policy/account validation.
create or replace function public.register_runtime_approval(
  target_runtime_id uuid,
  target_proposal_ref text,
  target_action text,
  target_payload_digest text,
  target_payload_summary jsonb,
  target_expires_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_org uuid;
  target_user uuid;
  existing public.approvals%rowtype;
  new_id uuid;
  summary jsonb;
  summary_toolkit text;
  summary_tool text;
  summary_version text;
  catalog_action text;
begin
  if not coalesce((select private.runtime_worker_serves_runtime(target_runtime_id)), false) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  if target_action is null or target_action = '' then
    raise check_violation using message = 'Unsupported approval action.';
  end if;
  if target_proposal_ref is null
     or target_proposal_ref !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise check_violation using message = 'A valid proposal reference is required.';
  end if;
  if coalesce(length(target_payload_digest), 0) <> 64
     or target_payload_digest !~ '^[0-9a-f]{64}$' then
    raise check_violation using message = 'A sha256 payload digest is required.';
  end if;

  summary := coalesce(target_payload_summary, '{}'::jsonb);
  if jsonb_typeof(summary) <> 'object' then
    raise check_violation using message = 'Payload summary must be a JSON object.';
  end if;
  if octet_length(summary::text) > 4096 then
    raise check_violation using message = 'Payload summary exceeds 4KB.';
  end if;
  if summary ?| array['body', 'description', 'notes', 'html', 'text'] then
    raise check_violation using message = 'Payload summary must not carry message bodies.';
  end if;

  if target_action not in ('gmail.send', 'calendar.create', 'calendar.update') then
    -- These are the gateway's bounded, redacted preview fields, not the actual
    -- arguments. Its digest covers the complete execution tuple and payload;
    -- the gateway verifies that digest and consumes the proposal before use.
    summary_toolkit := summary ->> 'toolkit';
    summary_tool := summary ->> 'tool';
    summary_version := summary ->> 'version';
    if not coalesce(
      jsonb_typeof(summary -> 'toolkit') = 'string'
      and summary_toolkit ~ '^[a-z][a-z0-9_]{0,99}$'
      and jsonb_typeof(summary -> 'tool') = 'string'
      and summary_tool ~ '^[A-Z][A-Z0-9_]{0,199}$'
      and jsonb_typeof(summary -> 'version') = 'string'
      and summary_version ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$'
      and jsonb_typeof(summary -> 'connected_account_id') = 'string'
      and length(btrim(summary ->> 'connected_account_id')) between 1 and 200
      and jsonb_typeof(summary -> 'arguments') = 'object', false
    ) then
      raise check_violation using message = 'A valid Composio execution preview is required.';
    end if;
    if exists (
      select 1 from jsonb_each(summary -> 'arguments') as argument(key, value)
      where jsonb_typeof(argument.value) <> 'string'
        or length(argument.key) > 200 or length(argument.value #>> '{}') > 200
    ) then
      raise check_violation using message = 'Composio preview arguments must be bounded strings.';
    end if;

    select policy.action into catalog_action
    from (values
      ('github', 'GITHUB_CREATE_AN_ISSUE_COMMENT', '20260815_00', 'github.issue_comment.create'),
      ('gmail', 'GMAIL_SEND_EMAIL', '20260826_00', 'gmail.email.send'),
      ('gmail', 'GMAIL_REPLY_TO_THREAD', '20260826_00', 'gmail.thread.reply'),
      ('googlecalendar', 'GOOGLECALENDAR_CREATE_EVENT', '20260826_00', 'googlecalendar.event.create'),
      ('googlecalendar', 'GOOGLECALENDAR_PATCH_EVENT', '20260826_00', 'googlecalendar.event.patch'),
      ('googlecalendar', 'GOOGLECALENDAR_DELETE_EVENT', '20260826_00', 'googlecalendar.event.delete'),
      ('slack', 'SLACK_CHAT_POST_MESSAGE', '20260826_00', 'slack.message.post'),
      ('slack', 'SLACK_ADD_REACTION_TO_AN_ITEM', '20260826_00', 'slack.reaction.add'),
      ('notion', 'NOTION_CREATE_NOTION_PAGE', '20260819_00', 'notion.page.create'),
      ('notion', 'NOTION_ADD_PAGE_CONTENT', '20260819_00', 'notion.page.append_content'),
      ('notion', 'NOTION_CREATE_COMMENT', '20260819_00', 'notion.comment.create'),
      ('linear', 'LINEAR_CREATE_LINEAR_ISSUE', '20260819_00', 'linear.issue.create'),
      ('linear', 'LINEAR_CREATE_LINEAR_COMMENT', '20260819_00', 'linear.comment.create'),
      ('linear', 'LINEAR_UPDATE_ISSUE', '20260819_00', 'linear.issue.update')
    ) as policy(toolkit, tool, version, action)
    where policy.toolkit = summary_toolkit
      and policy.tool = summary_tool
      and policy.version = summary_version;

    if target_action is distinct from catalog_action
       and target_action <> 'composio.' || summary_toolkit || '.' || lower(summary_tool) then
      raise check_violation using message = 'Unsupported approval action or mismatched execution preview.';
    end if;
  end if;

  select organization_id, user_id into target_org, target_user
  from public.runtime_instances where id = target_runtime_id;
  if target_user is null then
    raise object_not_in_prerequisite_state using message = 'Runtime has no owner to approve for.';
  end if;

  -- A decision file is addressed by proposal_ref and consumed once by the
  -- gateway. Reusing a different proposal's row leaves the new reference with
  -- no decision file, so distinct references must get distinct approvals.
  -- The unique index makes same-reference concurrent retries atomic.
  insert into public.approvals (
    organization_id, user_id, runtime_id, proposal_ref, action,
    payload_digest, payload_summary, status, expires_at
  ) values (
    target_org, target_user, target_runtime_id, target_proposal_ref, target_action,
    target_payload_digest, summary, 'pending',
    coalesce(target_expires_at, now() + interval '30 minutes')
  )
  on conflict (runtime_id, proposal_ref) where proposal_ref is not null do nothing
  returning id into new_id;

  if new_id is null then
    select * into existing from public.approvals
    where runtime_id = target_runtime_id and proposal_ref = target_proposal_ref;
    if existing.id is null
       or existing.user_id is distinct from target_user
       or existing.organization_id is distinct from target_org
       or existing.action is distinct from target_action
       or existing.payload_digest is distinct from target_payload_digest
       or existing.payload_summary is distinct from summary then
      raise check_violation using message = 'A proposal reference cannot change its owner or payload.';
    end if;
    -- Never renew an expired proposal or reset a resolved decision on retry.
    return existing.id;
  end if;

  insert into public.audit_events (
    organization_id, subject_user_id, actor_type, actor_id,
    event_type, object_type, object_id, metadata
  ) values (
    target_org, target_user, 'agent', target_runtime_id::text,
    'personal.action.requested', 'approval', new_id::text,
    jsonb_build_object('action', target_action, 'proposal_ref', target_proposal_ref)
  );
  return new_id;
end;
$$;

revoke all on function public.register_runtime_approval(uuid, text, text, text, jsonb, timestamptz) from public, anon;
grant execute on function public.register_runtime_approval(uuid, text, text, text, jsonb, timestamptz) to authenticated;

-- Apply the API's expiry boundary to direct authenticated DB updates as well.
-- Existing column grants still permit only status and resolved_at changes.
drop policy "users resolve their pending approvals" on public.approvals;
create policy "users resolve their pending approvals" on public.approvals
for update to authenticated
using (user_id = (select auth.uid()) and status = 'pending' and expires_at > now())
with check (user_id = (select auth.uid()) and status in ('approved', 'denied') and expires_at > now());
