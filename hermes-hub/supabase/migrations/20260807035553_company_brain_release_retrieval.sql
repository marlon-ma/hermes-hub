-- Company Brain release assembly + retrieval v1.
--
-- Hub-side FTS over released knowledge items, the member-facing search RPC,
-- capability-based (operator) policies for composing releases, and the
-- runtime-worker policies that let the host worker flip release/candidate
-- state after it materialises a release inside the company runtime.
--
-- PGVECTOR DEFERRAL: when company_brain_release_items grows past ~500 rows or
-- multilingual content lands, add a vector(1536) column plus an embedding
-- backfill job routed through company_config_jobs. Until then keyword FTS
-- (tsvector here, SQLite FTS5 inside the runtime) is the honest baseline —
-- do not build an embeddings service for a corpus this size.

alter table public.company_brain_release_items
  add column search tsvector
  generated always as (to_tsvector('english', title || ' ' || content)) stored;

create index company_brain_release_items_search_idx
  on public.company_brain_release_items using gin (search);

-- Member search over the *active* release only. SECURITY INVOKER on purpose:
-- RLS ("members view released brain items") still applies underneath, so the
-- function can never leak draft or retired content even if its own WHERE
-- clause were wrong.
create or replace function public.search_company_brain_knowledge(
  target_organization_id uuid,
  search_query text
)
returns table (
  item_id uuid,
  item_kind text,
  title text,
  snippet text,
  release_version integer,
  approved_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select
    item.id,
    item.item_kind,
    item.title,
    ts_headline(
      'english',
      item.content,
      websearch_to_tsquery('english', search_query),
      'MaxWords=35, MinWords=15, MaxFragments=1'
    ),
    release.version,
    release.approved_at
  from public.company_brain_release_items as item
  join public.company_brain_releases as release
    on release.id = item.release_id
  where item.organization_id = target_organization_id
    and release.status = 'active'
    and item.search @@ websearch_to_tsquery('english', search_query)
  order by ts_rank(item.search, websearch_to_tsquery('english', search_query)) desc
  limit 20;
$$;

revoke all on function public.search_company_brain_knowledge(uuid, text) from public, anon;
grant execute on function public.search_company_brain_knowledge(uuid, text) to authenticated;

-- Release composition authorizes on the company_brain_operator capability, not
-- membership.role: the learning review route already unified on the capability
-- (the two can disagree), and these policies keep RLS in agreement with it.
create policy "company operators view brain releases"
on public.company_brain_releases
for select to authenticated
using ((select private.can_manage_company_brain(organization_id)));

create policy "company operators create brain releases"
on public.company_brain_releases
for insert to authenticated
with check (
  created_by = (select auth.uid())
  and (select private.can_manage_company_brain(organization_id))
);

create policy "company operators update brain releases"
on public.company_brain_releases
for update to authenticated
using ((select private.can_manage_company_brain(organization_id)))
with check ((select private.can_manage_company_brain(organization_id)));

create policy "company operators create brain release items"
on public.company_brain_release_items
for insert to authenticated
with check ((select private.can_manage_company_brain(organization_id)));

create policy "company operators view learning candidates"
on public.company_learning_candidates
for select to authenticated
using ((select private.can_manage_company_brain(organization_id)));

-- The runtime worker is the only component that knows whether a release
-- actually reached the container, so it owns the terminal status flips.
-- NEW-row status is constrained so a worker can never mint a draft or
-- approve a release — only land, fail, or retire one.
create policy "runtime workers view brain releases"
on public.company_brain_releases
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));

create policy "runtime workers update brain release state"
on public.company_brain_releases
for update to authenticated
using ((select private.runtime_worker_serves_org(organization_id)))
with check (
  (select private.runtime_worker_serves_org(organization_id))
  and status in ('active', 'failed', 'retired')
);

create policy "runtime workers view brain release items"
on public.company_brain_release_items
for select to authenticated
using ((select private.runtime_worker_serves_org(organization_id)));

-- Candidates transition approved -> published exactly once, when the release
-- containing them goes live. USING pins the old row to 'approved', WITH CHECK
-- pins the new row to 'published'; no other worker write shape passes.
create policy "runtime workers publish released candidates"
on public.company_learning_candidates
for update to authenticated
using (
  (select private.runtime_worker_serves_org(organization_id))
  and status = 'approved'
)
with check (
  (select private.runtime_worker_serves_org(organization_id))
  and status = 'published'
);
