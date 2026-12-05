-- Supabase performance advisor (auth_rls_initplan): the three org room
-- policies call auth.uid() bare, so Postgres re-evaluates it for every
-- candidate row. Wrapping it as (select auth.uid()) lets the planner run it
-- once per statement as an InitPlan. Semantics are unchanged.

drop policy if exists "org members create rooms" on public.org_rooms;
create policy "org members create rooms"
on public.org_rooms for insert to authenticated
with check (private.is_org_member(organization_id) and created_by = (select auth.uid()));

drop policy if exists "org members send room messages" on public.org_room_messages;
create policy "org members send room messages"
on public.org_room_messages for insert to authenticated
with check (
  private.is_org_member(organization_id)
  and role = 'user'
  and author_user_id = (select auth.uid())
  and status = 'complete'
);

drop policy if exists "authors edit their own room messages" on public.org_room_messages;
create policy "authors edit their own room messages"
on public.org_room_messages for update to authenticated
using (private.is_org_member(organization_id) and author_user_id = (select auth.uid()) and role = 'user')
with check (private.is_org_member(organization_id) and author_user_id = (select auth.uid()) and role = 'user');
