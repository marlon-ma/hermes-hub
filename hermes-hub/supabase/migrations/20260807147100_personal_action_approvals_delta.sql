-- Personal write-action approvals: the delta on top of the shipped v1 loop.
--
-- The audit spec for "make the approvals table serve the promise it was built
-- for" was written before the one-tap approval loop landed. What already ships
-- (e639e1c..c08a12d + 14d0e7b) covers the core of that spec:
--   * request rail: personal_tool_gateway writes a signed proposal file; the
--     runtime worker (ApprovalSync) calls register_runtime_approval — the
--     worker-authorized SECURITY DEFINER registration the spec asked for
--     (authorization: private.runtime_worker_serves_runtime).
--   * resolution: action-aware Hub cards (48638f7) + Slack one-tap Block Kit
--     (14d0e7b) resolve via the existing 2-column (status, resolved_at) grant.
--   * execution: the worker writes the decision file back into the container;
--     the gateway re-verifies the sha256 digest and executes the exact bytes.
--     (The spec's alternative — a personal_action_execute runtime_job enqueued
--     by the Hub — is NOT built; the proposal-file rail already delivers the
--     same property with one fewer queue, so it is superseded, not missing.)
--   * idempotent registration per proposal (approvals_runtime_proposal_idx),
--     30-minute default expiry, expired cards filtered by the approvals page.
--
-- What was genuinely missing, delivered here:
--   1. calendar.update joins the action allowlist (spec: event updates were
--      named a target action kind; gateway + card wiring notes accompany this).
--   2. payload_summary validation: v1 accepted any jsonb. Now it must be an
--      object, <= 4096 bytes, with no "body"/"description"/"notes" key — the
--      summary is a preview, never the message body (the architecture's core
--      promise is that bodies never reach Supabase).
--   3. Duplicate-request dedupe by content: a retried proposal for the SAME
--      payload digest while one is still pending returns the existing pending
--      approval instead of stacking a second card.
--   4. An audit_events record ('personal.action.requested', actor_type
--      'agent') at registration time, so the request half of the loop is in
--      the ledger like the resolution half.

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
  existing_id uuid;
  new_id uuid;
  summary jsonb;
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  -- Allowlist of previewable personal write actions. Anything else is a bug in
  -- the caller, not something to persist as a pending write.
  if target_action not in ('gmail.send', 'calendar.create', 'calendar.update') then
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

  -- The summary is a PII-minimal preview (to/subject/when/counts), never the
  -- message body. Enforce shape and size here so no caller can turn the
  -- approvals table into a body store.
  summary := coalesce(target_payload_summary, '{}'::jsonb);
  if jsonb_typeof(summary) <> 'object' then
    raise check_violation using message = 'Payload summary must be a JSON object.';
  end if;
  if length(summary::text) > 4096 then
    raise check_violation using message = 'Payload summary exceeds 4KB.';
  end if;
  if summary ?| array['body', 'description', 'notes', 'html', 'text'] then
    raise check_violation using message = 'Payload summary must not carry message bodies.';
  end if;

  -- Idempotency: a re-register for the same proposal returns the same row.
  select id into existing_id
  from public.approvals
  where runtime_id = target_runtime_id and proposal_ref = target_proposal_ref;
  if existing_id is not null then
    return existing_id;
  end if;

  -- Content dedupe: identical payload already awaiting a decision on this
  -- runtime -> reuse the pending card instead of stacking another one.
  select id into existing_id
  from public.approvals
  where runtime_id = target_runtime_id
    and action = target_action
    and payload_digest = target_payload_digest
    and status = 'pending'
    and (expires_at is null or expires_at > now())
  order by created_at desc
  limit 1;
  if existing_id is not null then
    return existing_id;
  end if;

  select organization_id, user_id into target_org, target_user
  from public.runtime_instances
  where id = target_runtime_id;
  if target_user is null then
    raise object_not_in_prerequisite_state using message = 'Runtime has no owner to approve for.';
  end if;

  insert into public.approvals (
    organization_id, user_id, runtime_id, proposal_ref, action,
    payload_digest, payload_summary, status, expires_at
  ) values (
    target_org, target_user, target_runtime_id, target_proposal_ref, target_action,
    target_payload_digest, summary, 'pending',
    coalesce(target_expires_at, now() + interval '30 minutes')
  )
  returning id into new_id;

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
    target_org,
    target_user,
    'agent',
    target_runtime_id::text,
    'personal.action.requested',
    'approval',
    new_id::text,
    jsonb_build_object('action', target_action, 'proposal_ref', target_proposal_ref)
  );

  return new_id;
end;
$$;

revoke all on function public.register_runtime_approval(uuid, text, text, text, jsonb, timestamptz) from public, anon;
grant execute on function public.register_runtime_approval(uuid, text, text, text, jsonb, timestamptz) to authenticated;

comment on table public.approvals is
  'One-tap personal write approvals (plus the browser action gate). Rows are created only via SECURITY DEFINER RPCs (register_runtime_approval, request_browser_session); owners resolve via the 2-column (status, resolved_at) grant; runtime workers may only SELECT rows for runtimes they serve. payload_summary is a size- and shape-validated preview — message bodies never enter this table.';
