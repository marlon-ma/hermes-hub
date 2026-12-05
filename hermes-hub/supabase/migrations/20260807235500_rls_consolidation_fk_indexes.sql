-- Advisor baseline for the surviving hot tables (runs after Migration 42, so
-- dead-table lints are already gone).
--
-- (a) Each table below had two (approvals: three) permissive SELECT policies
--     for `authenticated` — one per audience — which Postgres evaluates as OR
--     anyway but the advisor flags (multiple_permissive_policies) and which
--     costs one extra policy evaluation per row. Merge each set into a single
--     policy whose qual is the verbatim OR of the existing quals, captured
--     from pg_policies in production on 2026-08-07. DO NOT re-derive the
--     predicates when editing this file — drift is the whole danger.
--     Worker UPDATE/INSERT policies stay separate from user policies on
--     purpose; only SELECT pairs are merged.
-- (b) Two tables carried a FOR ALL policy whose implicit SELECT overlapped a
--     dedicated SELECT policy. The ALL policy is split into INSERT/UPDATE/
--     DELETE, and its read side folds into the merged SELECT policy (for
--     organization_model_connections the admin read is already implied:
--     is_org_admin and is_org_member check the same memberships table, so
--     every admin passes the members SELECT policy).
-- (c) FK indexes for columns that appear in real query paths.
--
-- Remaining accepted findings are catalogued in
-- docs/security/advisor-acceptances.md.

-- ---------------------------------------------------------------------------
-- (a) SELECT policy consolidation — quals pasted verbatim.
-- ---------------------------------------------------------------------------

-- approvals: three audiences (owner, browser worker, serving runtime worker).
drop policy "browser worker reads action approvals" on public.approvals;
drop policy "users view their approvals" on public.approvals;
drop policy "workers read approvals for their runtimes" on public.approvals;
create policy "owners, browser worker and serving workers read approvals"
on public.approvals
for select to authenticated
using (
  (user_id = ( select auth.uid() ))
  or ( select private.is_browser_worker() )
  or ((runtime_id is not null) and ( select private.runtime_worker_serves_runtime(approvals.runtime_id) ))
);

drop policy "browser worker reads sessions" on public.browser_sessions;
drop policy "users view their browser sessions" on public.browser_sessions;
create policy "owners and browser worker read sessions"
on public.browser_sessions
for select to authenticated
using (
  (owner_user_id = ( select auth.uid() ))
  or ( select private.is_browser_worker() )
);

drop policy "company operators view config revisions" on public.company_brain_config_revisions;
drop policy "runtime workers view config revisions" on public.company_brain_config_revisions;
create policy "operators and runtime workers view config revisions"
on public.company_brain_config_revisions
for select to authenticated
using (
  ( select private.can_manage_company_brain(company_brain_config_revisions.organization_id) )
  or ( select private.runtime_worker_serves_org(company_brain_config_revisions.organization_id) )
);

drop policy "company operators view config jobs" on public.company_config_jobs;
drop policy "runtime workers view company config jobs" on public.company_config_jobs;
create policy "operators and runtime workers view config jobs"
on public.company_config_jobs
for select to authenticated
using (
  ( select private.can_manage_company_brain(company_config_jobs.organization_id) )
  or ( select private.runtime_worker_serves_org(company_config_jobs.organization_id) )
);

drop policy "assigned workers view personal agent setup" on public.personal_agent_setups;
drop policy "users view their personal agent setup" on public.personal_agent_setups;
create policy "owners and assigned workers view personal agent setup"
on public.personal_agent_setups
for select to authenticated
using (
  ((user_id = ( select auth.uid() )) and ( select private.is_org_member(personal_agent_setups.organization_id) ))
  or ((runtime_id is not null) and ( select private.runtime_worker_serves_runtime(personal_agent_setups.runtime_id) ))
);

drop policy "company operators view offboardings" on public.personal_offboardings;
drop policy "runtime workers view offboardings" on public.personal_offboardings;
create policy "operators and runtime workers view offboardings"
on public.personal_offboardings
for select to authenticated
using (
  ( select private.can_manage_company_brain(personal_offboardings.organization_id) )
  or ( select private.runtime_worker_serves_org(personal_offboardings.organization_id) )
);

drop policy "users view their personal Slack deliveries" on public.personal_slack_deliveries;
drop policy "workers view assigned personal Slack deliveries" on public.personal_slack_deliveries;
create policy "owners and assigned workers view personal Slack deliveries"
on public.personal_slack_deliveries
for select to authenticated
using (
  ((user_id = ( select auth.uid() )) and ( select private.is_org_member(personal_slack_deliveries.organization_id) ))
  or ( select private.runtime_worker_serves_runtime(personal_slack_deliveries.runtime_id) )
);

drop policy "users view their task notifications" on public.personal_task_notifications;
drop policy "workers view assigned task notifications" on public.personal_task_notifications;
create policy "owners and assigned workers view task notifications"
on public.personal_task_notifications
for select to authenticated
using (
  ((user_id = ( select auth.uid() )) and ( select private.is_org_member(personal_task_notifications.organization_id) ))
  or ( select private.runtime_worker_serves_runtime(personal_task_notifications.runtime_id) )
);

drop policy "owners view their agent routines" on public.runtime_agent_routines;
drop policy "runtime workers view agent routines" on public.runtime_agent_routines;
create policy "owners and runtime workers view agent routines"
on public.runtime_agent_routines
for select to authenticated
using (
  ((user_id = ( select auth.uid() )) and ( select private.is_org_member(runtime_agent_routines.organization_id) ))
  or ( select private.runtime_worker_serves_runtime(runtime_agent_routines.runtime_id) )
);

drop policy "assigned workers read task ops for their runtimes" on public.runtime_agent_task_ops;
drop policy "requesters read their task ops" on public.runtime_agent_task_ops;
create policy "requesters and assigned workers read task ops"
on public.runtime_agent_task_ops
for select to authenticated
using (
  ((requested_by = ( select auth.uid() )) and ( select private.is_org_member(runtime_agent_task_ops.organization_id) ))
  or ( select private.runtime_worker_serves_runtime(runtime_agent_task_ops.runtime_id) )
);

drop policy "assigned workers read tasks for their runtimes" on public.runtime_agent_tasks;
drop policy "owners read tasks for their runtime" on public.runtime_agent_tasks;
create policy "owners and assigned workers read tasks"
on public.runtime_agent_tasks
for select to authenticated
using (
  (( select private.is_org_member(runtime_agent_tasks.organization_id) ) and (exists ( select 1
   from public.runtime_instances instance
  where (instance.id = runtime_agent_tasks.runtime_id))))
  or ( select private.runtime_worker_serves_runtime(runtime_agent_tasks.runtime_id) )
);

drop policy "members view authorized runtime instances" on public.runtime_instances;
drop policy "workers view assigned runtime instances" on public.runtime_instances;
create policy "members and assigned workers view runtime instances"
on public.runtime_instances
for select to authenticated
using (
  (( select private.is_org_member(runtime_instances.organization_id) ) and (((workspace_mode = 'personal'::text) and (user_id = ( select auth.uid() ))) or ((workspace_mode = 'company'::text) and ( select private.can_access_runtime(runtime_instances.id, runtime_instances.organization_id, ( select auth.uid() ), runtime_instances.workspace_mode) ))))
  or ( select private.runtime_worker_serves_runtime(runtime_instances.id) )
);

drop policy "runtime workers view assigned runtime jobs" on public.runtime_jobs;
drop policy "users view their runtime jobs" on public.runtime_jobs;
create policy "owners and assigned workers view runtime jobs"
on public.runtime_jobs
for select to authenticated
using (
  (user_id = ( select auth.uid() ))
  or ( select private.runtime_worker_serves_runtime(runtime_jobs.runtime_id) )
);

drop policy "assigned workers view runtime provisioning requests" on public.runtime_provisioning_requests;
drop policy "users view their runtime provisioning status" on public.runtime_provisioning_requests;
create policy "owners and assigned workers view provisioning requests"
on public.runtime_provisioning_requests
for select to authenticated
using (
  (user_id = ( select auth.uid() ))
  or ((assigned_worker_user_id = ( select auth.uid() )) and ( select private.runtime_worker_serves_runtime(runtime_provisioning_requests.runtime_id) ))
);

-- ---------------------------------------------------------------------------
-- (b) Split the two FOR ALL policies whose implicit SELECT duplicated a
--     dedicated SELECT policy.
-- ---------------------------------------------------------------------------

-- agent_browser_policies: owner qual pasted verbatim from
-- "owners manage installed agent browser policy" (FOR ALL, using = with check).
drop policy "owners manage installed agent browser policy" on public.agent_browser_policies;
drop policy "browser worker reads browser policies" on public.agent_browser_policies;
create policy "owners and browser worker read browser policies"
on public.agent_browser_policies
for select to authenticated
using (
  ( select private.is_browser_worker() )
  or (exists ( select 1
   from public.agent_installations installation
  where ((installation.id = agent_browser_policies.installation_id) and (installation.owner_user_id = ( select auth.uid() )))))
);
create policy "owners insert installed agent browser policy"
on public.agent_browser_policies
for insert to authenticated
with check (
  exists ( select 1
   from public.agent_installations installation
  where ((installation.id = agent_browser_policies.installation_id) and (installation.owner_user_id = ( select auth.uid() ))))
);
create policy "owners update installed agent browser policy"
on public.agent_browser_policies
for update to authenticated
using (
  exists ( select 1
   from public.agent_installations installation
  where ((installation.id = agent_browser_policies.installation_id) and (installation.owner_user_id = ( select auth.uid() ))))
)
with check (
  exists ( select 1
   from public.agent_installations installation
  where ((installation.id = agent_browser_policies.installation_id) and (installation.owner_user_id = ( select auth.uid() ))))
);
create policy "owners delete installed agent browser policy"
on public.agent_browser_policies
for delete to authenticated
using (
  exists ( select 1
   from public.agent_installations installation
  where ((installation.id = agent_browser_policies.installation_id) and (installation.owner_user_id = ( select auth.uid() ))))
);

-- organization_model_connections: every admin is a member (both predicates
-- check public.memberships with role narrowing only in is_org_admin), so the
-- existing "members view company model status" SELECT policy already covers
-- admin reads; the ALL policy only needs its write actions.
drop policy "admins manage company model connections" on public.organization_model_connections;
create policy "admins insert company model connections"
on public.organization_model_connections
for insert to authenticated
with check (( select private.is_org_admin(organization_model_connections.organization_id) ));
create policy "admins update company model connections"
on public.organization_model_connections
for update to authenticated
using (( select private.is_org_admin(organization_model_connections.organization_id) ))
with check (( select private.is_org_admin(organization_model_connections.organization_id) ));
create policy "admins delete company model connections"
on public.organization_model_connections
for delete to authenticated
using (( select private.is_org_admin(organization_model_connections.organization_id) ));

-- company_integrations keeps its operator FOR ALL + worker UPDATE pair: the
-- worker's UPDATE authorization must stay separate (spec rule: only SELECT
-- pairs merge), and the enforce_company_integration_update trigger is the real
-- write fence. Accepted; see docs/security/advisor-acceptances.md.

-- ---------------------------------------------------------------------------
-- (c) FK indexes on real query paths (create index concurrently is not
--     available inside migrations; these tables are tiny, plain is fine).
-- ---------------------------------------------------------------------------

-- Worker lease-reap queries filter claimed_by (claim loops in
-- hermes_runtime_worker.py PATCH with claimed_by=eq.<uid>).
create index if not exists runtime_jobs_claimed_by_idx
  on public.runtime_jobs (claimed_by);

-- Owner-scoped lookups filter user_id without organization_id (e.g. personal
-- runtime resolution in lib/hermes).
create index if not exists runtime_instances_user_idx
  on public.runtime_instances (user_id);

-- Worker setup sync fetches by runtime_id.
create index if not exists personal_agent_setups_runtime_idx
  on public.personal_agent_setups (runtime_id);

-- Cross-org share resolution filters grantee_organization_id.
create index if not exists shared_project_grants_grantee_org_idx
  on public.shared_project_grants (grantee_organization_id);

-- Slack identity resolution scopes by organization.
create index if not exists platform_identities_organization_idx
  on public.platform_identities (organization_id);

-- shared_project_messages(shared_project_id): already covered — the primary
-- key (shared_project_id, "position") leads with the FK column. Verified, no
-- new index needed.
