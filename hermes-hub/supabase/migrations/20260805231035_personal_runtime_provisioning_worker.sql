-- Runtime workers may read only the Personal Agent setup attached to an
-- explicitly assigned runtime. Employees keep the existing owner-only policy.
drop policy if exists "assigned workers view personal agent setup"
  on public.personal_agent_setups;

create policy "assigned workers view personal agent setup"
on public.personal_agent_setups
for select to authenticated
using (
  runtime_id is not null
  and (select private.runtime_worker_serves_runtime(runtime_id))
);

-- Column grants remain intentionally narrow. RLS above is the runtime-level
-- identity boundary; no worker receives table-wide or service-role access.
grant select (
  id,
  organization_id,
  runtime_id,
  display_name,
  purpose,
  start_mode,
  inherits_company_knowledge,
  inherits_company_skills,
  status,
  created_at,
  updated_at
) on public.personal_agent_setups to authenticated;
