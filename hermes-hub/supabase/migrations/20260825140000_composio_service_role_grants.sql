-- Give service_role the table privileges the Composio control plane actually
-- needs. Append-only follow-up to 20260824120000_personal_composio_control_plane.sql.
--
-- That migration locked the tables down with
--   revoke all on <table> from public, anon, authenticated;
-- and then re-granted only `select` to `authenticated`. Revoking from PUBLIC
-- also strips what service_role inherits through it, so service_role was left
-- holding just REFERENCES/TRIGGER/TRUNCATE — no SELECT, INSERT, UPDATE or
-- DELETE on any of the four tables.
--
-- Every server-side Composio path uses the service-role client
-- (createAdminClient() in the accounts/connect/triggers/offboarding routes),
-- because rows are scoped in code to the identity resolved on the server rather
-- than by RLS on a browser session. With no privileges those queries failed,
-- and `storeUnavailable()` mapped the failure to
--   503 {"error":"Connections are unavailable right now."}
-- which is what /connections showed instead of the connected-apps list.
--
-- Privileges below match the operations in lib/composio/*.ts and nothing more:
--   accounts  select/insert/update/delete  (upsert = insert + update)
--   sessions  select/insert/update/delete  (encrypted session cache)
--   triggers  select/insert/update/delete
--   audit     select/insert                (append-only by contract)
-- The browser-facing grants are deliberately untouched: `authenticated` keeps
-- select-only on the owner-visible tables, and no grant is added for `anon`.

grant select, insert, update, delete on public.personal_composio_accounts to service_role;
grant select, insert, update, delete on public.personal_composio_sessions to service_role;
grant select, insert, update, delete on public.personal_composio_triggers to service_role;
grant select, insert on public.personal_tool_audit to service_role;

-- Read-only: the policy registry is source-controlled seed data, so nothing
-- server-side should be mutating it at runtime.
grant select on public.personal_tool_policies to service_role;
