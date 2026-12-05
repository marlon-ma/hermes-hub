-- The one-tap approval loop: let a runtime register a pending write for its
-- owner to approve, without the runtime ever holding Supabase credentials.
--
-- The personal tool gateway (in-container) writes a signed proposal file when an
-- agent attempts a protected write (gmail.send / calendar.create). The runtime
-- WORKER — host-side, already credentialed and already serving the runtime for
-- Kanban/chat — reads that proposal over docker exec and calls
-- `register_runtime_approval`, which inserts a pending `approvals` row for the
-- runtime's owner. The owner approves in the Hub (existing approve/deny route);
-- the worker sees the terminal status and writes a decision file back into the
-- container; the gateway re-verifies the digest and executes the exact bytes.
-- No new credential-holding sidecar: the trust boundary (container stays
-- credential-free, gateway never touches Supabase) is preserved by keeping the
-- Supabase side entirely on the host worker.
--
-- `approvals` predates runtimes, so it carries owner+org but no runtime handle.
-- Two nullable columns close that gap without disturbing existing rows:
--   runtime_id  — ties a row to its runtime so a serving worker can read status
--   proposal_ref — the gateway's proposal uuid, so the worker maps a resolved
--                  approval back to the file to write the decision into (making
--                  the worker stateless and restart-safe).

alter table public.approvals
  add column if not exists runtime_id uuid references public.runtime_instances(id) on delete cascade,
  add column if not exists proposal_ref text
    check (proposal_ref is null or proposal_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');

-- One approval per (runtime, proposal): a retried register is a no-op, so a
-- worker that crashes mid-loop never creates duplicate cards for one send.
create unique index if not exists approvals_runtime_proposal_idx
  on public.approvals (runtime_id, proposal_ref)
  where proposal_ref is not null;

-- The worker polls resolved approvals for the runtimes it serves.
create index if not exists approvals_runtime_status_idx
  on public.approvals (runtime_id, status)
  where runtime_id is not null;

-- A serving worker may read (only) the approvals for its own runtimes, so it can
-- see a decision and write it back. It never gains INSERT/UPDATE on the table —
-- registration is definer-only, and resolution stays the owner's (existing
-- "users resolve their pending approvals" policy).
create policy "workers read approvals for their runtimes"
on public.approvals
for select to authenticated
using (
  runtime_id is not null
  and (select private.runtime_worker_serves_runtime(runtime_id))
);

-- Registration path. SECURITY DEFINER so the worker never holds INSERT; the body
-- re-derives the owner from the runtime and checks the worker actually serves it.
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
begin
  if not (select private.runtime_worker_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This worker does not serve that runtime.';
  end if;
  -- v1 allowlist: only the two previewable actions. Anything else is a bug in
  -- the caller, not something to persist as a pending write.
  if target_action not in ('gmail.send', 'calendar.create') then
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

  -- Idempotency: a re-register for the same proposal returns the same row.
  select id into existing_id
  from public.approvals
  where runtime_id = target_runtime_id and proposal_ref = target_proposal_ref;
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
    target_payload_digest, coalesce(target_payload_summary, '{}'::jsonb), 'pending',
    coalesce(target_expires_at, now() + interval '30 minutes')
  )
  returning id into new_id;
  return new_id;
end;
$$;

revoke all on function public.register_runtime_approval(uuid, text, text, text, jsonb, timestamptz) from public, anon;
grant execute on function public.register_runtime_approval(uuid, text, text, text, jsonb, timestamptz) to authenticated;
