-- Personal Slack could never have connected.
--
-- `savePersonalSlackIdentity` upserts with `onConflict: "user_id,provider"`, but
-- the only unique constraint on the table was
-- `(provider, provider_tenant_id, provider_user_id)`. PostgREST turns that
-- option into `ON CONFLICT (user_id, provider)`, Postgres finds no matching
-- constraint, and the statement fails — so every attempt ended as `save_failed`
-- after the entire OIDC handshake had already succeeded. `platform_identities`
-- held 0 rows, which is the evidence: this path had never run to completion.
--
-- The two constraints are complementary, not alternatives:
--
--   (user_id, provider)                                -- added here
--       One identity per person per provider, so reconnecting — or moving to a
--       different Slack account — updates in place instead of accumulating rows.
--       This is what the upsert targets.
--
--   (provider, provider_tenant_id, provider_user_id)   -- already present
--       One Slack account cannot be claimed by two Hawala users. This is the
--       one that raises 23505, which the caller maps to `identity_in_use`.
--
-- Safe to add unconditionally here: the table was empty and had no duplicate
-- (user_id, provider) pair.

alter table public.platform_identities
  add constraint platform_identities_user_provider_key
  unique (user_id, provider);

comment on constraint platform_identities_user_provider_key on public.platform_identities is
  'Upsert target for savePersonalSlackIdentity (onConflict user_id,provider): one identity per user per provider, so reconnecting updates in place. Complements platform_identities_provider_provider_tenant_id_provider_us_key, which stops one Slack account from being claimed by two Hawala users and is what raises 23505 -> identity_in_use.';
