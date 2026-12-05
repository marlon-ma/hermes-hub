-- The worker's publish flip (approved -> published on release activation)
-- silently matched zero rows: an UPDATE whose WHERE reads existing column
-- values requires the rows to be visible under SELECT policies too, and
-- runtime workers had none on company_learning_candidates. Same lesson as the
-- column-grant one from 2026-08-06, one level up the stack.
create policy "runtime workers view learning candidates"
on public.company_learning_candidates
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));
