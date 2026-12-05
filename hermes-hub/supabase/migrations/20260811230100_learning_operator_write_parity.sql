-- Close the authorization split on the Company Learning review path.
--
-- The API routes (app/api/company-learning/candidates/[id]) authorize with
-- requireCompanyBrainOperator() -> private.can_manage_company_brain(), which is
-- the `company_brain_operator` capability grant and does NOT include org admins
-- automatically. But the table policies still gate writes on
-- private.is_org_admin():
--   * company_learning_candidates UPDATE  ("admins review learning candidates")
--   * company_learning_reviews    INSERT  ("admins append learning reviews")
--
-- So a capability operator who is not also an org admin passes the route and
-- then matches ZERO rows under RLS — surfacing as a misleading 409 "already
-- reviewed". The reverse (admin without the grant) is blocked at the route.
-- Today it only works because one person holds both; a second operator breaks it.
--
-- Fix: make the write (and reviews-read) policies accept EITHER an org admin OR
-- a brain operator. The union keeps every currently-working actor and grants
-- the operator the writes the route already assumes. (Pure capability-only,
-- as an old code comment mused, would instead strip admins who lack the grant.)

drop policy if exists "admins review learning candidates" on public.company_learning_candidates;
create policy "operators review learning candidates" on public.company_learning_candidates
for update to authenticated
using (
  (select private.is_org_admin(organization_id))
  or (select private.can_manage_company_brain(organization_id))
)
with check (
  (select private.is_org_admin(organization_id))
  or (select private.can_manage_company_brain(organization_id))
);

drop policy if exists "admins append learning reviews" on public.company_learning_reviews;
create policy "operators append learning reviews" on public.company_learning_reviews
for insert to authenticated
with check (
  actor_user_id = (select auth.uid())
  and (
    (select private.is_org_admin(organization_id))
    or (select private.can_manage_company_brain(organization_id))
  )
);

-- An operator who can now write reviews should also be able to read the history
-- they contribute to. The candidates SELECT already has an operator policy
-- (20260807035553); mirror it for reviews.
drop policy if exists "submitters and admins view learning reviews" on public.company_learning_reviews;
create policy "submitters operators and admins view learning reviews" on public.company_learning_reviews
for select to authenticated
using (
  (select private.is_org_admin(organization_id))
  or (select private.can_manage_company_brain(organization_id))
  or exists (
    select 1 from public.company_learning_candidates as candidate
    where candidate.id = candidate_id
      and candidate.submitted_by = (select auth.uid())
  )
);
