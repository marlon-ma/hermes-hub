-- Browser chat now travels directly from the co-located Hub to the authorized
-- loopback runtime. Authenticated users must no longer be able to put plaintext
-- dashboard messages into the central runtime queue.
drop policy if exists "users create authorized runtime jobs"
  on public.runtime_jobs;

revoke insert on public.runtime_jobs from authenticated;
revoke insert (
  organization_id,
  user_id,
  conversation_id,
  session_id,
  message,
  workspace_mode,
  input_content,
  source,
  source_metadata,
  runtime_profile,
  runtime_id
) on public.runtime_jobs from authenticated;

comment on table public.runtime_jobs is
  'Legacy worker queue retained for server-side channel adapters; Hermes Hub dashboard chat must use the direct loopback runtime transport.';
