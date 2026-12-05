-- Server routes append connector/approval audit rows through the service-role
-- client (audit_events is system-authored — 20260806171114 removed the
-- authenticated INSERT so privileged users cannot hand-write evidence). The
-- service key never leaves server code, which is exactly the boundary
-- "system-authored" means here.
grant insert on public.audit_events to service_role;
