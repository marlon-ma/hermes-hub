-- The job queue is a courier, not an archive.
--
-- DEPLOYMENT_HANDOFF §2 draws the boundary: dashboard message bodies, Hermes
-- replies, and session history must not live in Supabase. On 2026-08-06 the
-- live project held 33 completed jobs still carrying their plaintext `message`
-- and 3256 `runtime_job_events` rows carrying every assistant token — roughly
-- 1.2MB of conversation text. The durable history belongs in each runtime's own
-- SQLite, on the host the operator controls.
--
-- Clearing `message` from the worker's PATCH is not an option: `authenticated`
-- holds UPDATE on eight columns and `message` is deliberately not one of them
-- (it is insert-only). Naming it makes PostgREST reject the whole statement with
-- 403, which takes the worker down entirely. A BEFORE UPDATE trigger mutates NEW
-- after the column privilege check, so it needs no grant — and unlike worker
-- code, no future writer can forget to do it.

-- `message` is NOT NULL with CHECK (length between 1 and 20000), so a finished
-- job cannot simply be nulled. Make the length floor conditional on status: a
-- queued or running job must still carry a real prompt — that guarantee is why
-- the constraint exists — while a terminal job is allowed to be empty.
--
-- Consequence worth knowing before adding a retry path: once a job is terminal
-- its body is gone, so moving it back to 'queued' or 'running' now fails this
-- check. That is intentional — a job is a one-shot record of one request. Retry
-- by inserting a new row, not by reviving a finished one. Verified 2026-08-06:
-- no code path currently does this.
alter table public.runtime_jobs drop constraint if exists runtime_jobs_message_check;
alter table public.runtime_jobs add constraint runtime_jobs_message_check
  check (
    case
      when status in ('completed', 'failed', 'cancelled') then length(message) <= 20000
      else length(message) between 1 and 20000
    end
  );

create or replace function private.clear_completed_runtime_job_message()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Terminal states only. A running job still needs its prompt.
  if new.status in ('completed', 'failed', 'cancelled') then
    new.message := '';
    new.input_content := null;
  end if;
  return new;
end;
$$;

revoke all on function private.clear_completed_runtime_job_message() from public, anon, authenticated;

drop trigger if exists clear_completed_runtime_job_message on public.runtime_jobs;
create trigger clear_completed_runtime_job_message
  before update on public.runtime_jobs
  for each row
  execute function private.clear_completed_runtime_job_message();

-- Backfill: everything already finished has no further use for its plaintext.
-- Job metadata (id, timestamps, status, error, routing) is untouched.
update public.runtime_jobs
   set message = '',
       input_content = null
 where status in ('completed', 'failed', 'cancelled')
   and (message <> '' or input_content is not null);

-- runtime_job_events mirrored every assistant frame so the browser could replay
-- a stream it could not reach. That reader is gone: dashboard chat streams over
-- loopback and /api/hermes/chat/[jobId] answers 410. The worker no longer writes
-- here at all. Empty it and say so on the table, so nobody wires it back up.
delete from public.runtime_job_events;

comment on table public.runtime_job_events is
  'Retired. Mirrored Hermes stream frames for a browser reader that no longer '
  'exists; dashboard chat streams over loopback. The worker does not write here '
  'and nothing reads it. Do not reintroduce — persisting frames puts assistant '
  'replies in Supabase, which the trust boundary forbids.';

comment on column public.runtime_jobs.message is
  'Transport only. Emptied by clear_completed_runtime_job_message once the job '
  'reaches a terminal state; NOT NULL, so it becomes an empty string rather '
  'than null. Insert-only for authenticated by design — naming it in an UPDATE '
  'makes PostgREST reject the statement with 403.';
