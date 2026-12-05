-- OAuth callbacks, authorization codes, provider tokens, and connector status
-- now travel synchronously over the Hub host's authenticated loopback broker.
-- The Data API must not remain a dashboard-accessible connection transport.

drop policy if exists "users create their personal connection jobs"
  on public.runtime_connection_jobs;
drop policy if exists "users view their personal connection jobs"
  on public.runtime_connection_jobs;
revoke insert on public.runtime_connection_jobs from authenticated;
revoke insert (organization_id, user_id, provider, operation, request)
  on public.runtime_connection_jobs from authenticated;

drop policy if exists "company operators create integration jobs"
  on public.company_integration_jobs;
drop policy if exists "company operators view integration jobs"
  on public.company_integration_jobs;
revoke insert on public.company_integration_jobs from authenticated;
revoke insert (organization_id, runtime_id, provider, operation, request, created_by)
  on public.company_integration_jobs from authenticated;

-- Remove the retired connection history entirely. Updating completed rows is
-- intentionally blocked by their transition triggers, so deletion is the only
-- reliable way to guarantee old OAuth payload/result data is no longer stored.
delete from public.runtime_connection_jobs;
delete from public.company_integration_jobs;

comment on table public.runtime_connection_jobs is
  'Retired dashboard connection queue. Personal connector control uses the Hub host loopback broker.';
comment on table public.company_integration_jobs is
  'Retired dashboard connection queue. Company connector control uses the Hub host loopback broker.';
