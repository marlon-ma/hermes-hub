-- The Slack interactions webhook has no browser session, so it resolves
-- approvals through the service-role client — which had zero grants on
-- approvals (this schema grants service_role column-by-column, never broadly).
-- Minimum surface: read to find the row, write only the two resolution columns.
grant select on public.approvals to service_role;
grant update (status, resolved_at) on public.approvals to service_role;
