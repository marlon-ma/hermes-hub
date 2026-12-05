-- Office presence → hub Agents tab
--
-- The office adapter reports chat run transitions to the runtime worker's
-- loopback kanban bridge (POST /v1/presence); the worker relays them here so
-- an agent working in the office shows "working" on the hub Agents tab.
--
-- The caller is the Hermes runtime bridge service account — the same account
-- that calls public.grant_personal_registrar — never a browser user, so
-- authorization mirrors that function: private.is_hermes_runtime_bridge()
-- (20260809140000_auto_grant_personal_registrar.sql).
--
-- Office agent ids are kanban assignee names == container profile names.
-- Registrar-registered definitions carry the runtime-scoped slug
-- left(normalized, 53) || '-' || left(runtime hex, 8)
-- (20260806080000_runtime_agent_registrar.sql), so the lookup tries that
-- scoped slug first and falls back to a case-insensitive display-name match.
-- An office agent with no hub definition is not an error — the office roster
-- is wider than the registry — so the function reports matched=false and
-- writes nothing.

create or replace function private.upsert_runtime_agent_presence(
  target_runtime_id uuid,
  target_agent text,
  target_status text,
  target_summary text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  agent_key text;
  scoped_slug text;
  installation_row record;
begin
  if not private.is_hermes_runtime_bridge() then
    raise insufficient_privilege
      using message = 'Only the Hermes runtime bridge may report agent presence.';
  end if;
  if target_status not in ('ready', 'working', 'waiting', 'needs_you', 'paused', 'offline') then
    raise check_violation using message = 'Unknown presence status.';
  end if;
  if char_length(coalesce(target_summary, '')) > 500 then
    raise check_violation using message = 'Presence summary is too long.';
  end if;

  agent_key := trim(coalesce(target_agent, ''));
  if agent_key !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' then
    raise check_violation using message = 'Invalid agent id.';
  end if;

  scoped_slug := left(
    trim(both '-' from lower(regexp_replace(agent_key, '[^a-zA-Z0-9]+', '-', 'g'))), 53
  ) || '-' || left(replace(target_runtime_id::text, '-', ''), 8);

  select installation.id as installation_id,
         installation.agent_definition_id,
         installation.organization_id,
         installation.owner_user_id
  into installation_row
  from public.agent_installations as installation
  join public.agent_definitions as definition
    on definition.id = installation.agent_definition_id
  where installation.runtime_id = target_runtime_id
    and installation.status = 'active'
    and (definition.slug = scoped_slug or lower(definition.name) = lower(agent_key))
  order by (definition.slug = scoped_slug) desc, definition.updated_at desc
  limit 1;

  if installation_row.installation_id is null then
    return jsonb_build_object('matched', false);
  end if;

  insert into public.agent_presence_snapshots as snapshot (
    organization_id, agent_definition_id, installation_id, owner_user_id, status, summary
  ) values (
    installation_row.organization_id,
    installation_row.agent_definition_id,
    installation_row.installation_id,
    installation_row.owner_user_id,
    target_status,
    left(coalesce(trim(target_summary), ''), 500)
  )
  on conflict (agent_definition_id, installation_id) do update
  set status = excluded.status,
      -- An empty incoming summary keeps the last one: "idle" reports carry
      -- no text and must not blank what the card shows.
      summary = case
        when excluded.summary <> '' then excluded.summary
        else snapshot.summary
      end,
      updated_at = now();

  return jsonb_build_object(
    'matched', true,
    'agent_id', installation_row.agent_definition_id,
    'status', target_status
  );
end;
$$;

grant execute on function private.upsert_runtime_agent_presence(uuid, text, text, text) to authenticated;
revoke all on function private.upsert_runtime_agent_presence(uuid, text, text, text) from public, anon;

-- PostgREST only exposes functions on the public schema; the private function
-- keeps the authorization check.
create or replace function public.upsert_runtime_agent_presence(
  target_runtime_id uuid,
  target_agent text,
  target_status text,
  target_summary text default null
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.upsert_runtime_agent_presence(
    target_runtime_id, target_agent, target_status, target_summary
  );
$$;

grant execute on function public.upsert_runtime_agent_presence(uuid, text, text, text) to authenticated;
revoke all on function public.upsert_runtime_agent_presence(uuid, text, text, text) from public, anon;
