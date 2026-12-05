-- The scope-bearing share RPC replaced the 6-argument versions, but
-- `create or replace` only rewrites the same signature — the old overloads
-- survived. They are harmless (a legacy call would write scope='tasks', which
-- is this release's only supported scope) but they add a second code path to
-- audit, so drop them now that every caller speaks the new signature.

drop function if exists public.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz);
drop function if exists private.share_agent_definition_with_expiry(uuid, text, boolean, text, text, timestamptz);
