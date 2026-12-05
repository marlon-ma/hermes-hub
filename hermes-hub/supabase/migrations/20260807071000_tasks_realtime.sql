-- Live /tasks: publish runtime_agent_tasks changes over Supabase Realtime.
--
-- The board page keeps polling as its source of truth; a change event is only
-- a nudge to refetch sooner. Realtime postgres_changes enforces the table's
-- RLS per subscriber (WALRUS), so a viewer receives events only for rows the
-- select policies already let them read — personal rows stay owner-only.
--
-- Idempotent: adding a table to the publication twice is an error, so guard.

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'runtime_agent_tasks'
  ) then
    alter publication supabase_realtime add table public.runtime_agent_tasks;
  end if;
end;
$$;
