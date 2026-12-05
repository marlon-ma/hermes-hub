-- Nothing could write platform_identities.
--
-- 20260806000454 is named `grant_personal_slack_service_role` and reads like it
-- opened the whole Personal Slack path, but it only covered *ingress* — the
-- server reading an identity to route an inbound DM, and inserting the job:
--
--     grant select on public.platform_identities to service_role;
--     grant select on public.runtime_workspace_access to service_role;
--     grant select on public.runtime_instances    to service_role;
--     grant insert on public.runtime_jobs         to service_role;
--     grant insert on public.personal_slack_deliveries to service_role;
--
-- The other direction — the OAuth callback *writing* the identity after
-- verifying Slack's id_token — was never granted. Combined with
-- 20260805232827 revoking insert/update from `authenticated` (correct: a client
-- must not be able to claim an identity it did not prove), no role except
-- `postgres` could write the table at all. Every connection attempt therefore
-- completed the full OIDC handshake and then died on the upsert as
-- `save_failed`.
--
-- Reproduced against the live project before and after: the same POST that
-- returned `42501 permission denied for table platform_identities` returns 201.
--
-- insert and update only. `authenticated` keeps delete, so disconnecting stays a
-- first-party action under RLS and does not need the service key.

grant insert, update on public.platform_identities to service_role;

comment on table public.platform_identities is
  'External identities (Slack OIDC, etc.) linked to a Hawala user. Writes are server-only: authenticated lost insert/update in 20260805232827 so a client cannot claim an identity it did not prove, and savePersonalSlackIdentity performs the upsert with the service key after verifying the id_token. authenticated keeps select and delete so a person can see and disconnect their own link under RLS.';
