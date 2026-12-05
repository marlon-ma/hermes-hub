-- Office inbox → hub notification rail (Phase 6 / 6.1)
--
-- The office adapter proxies notifications.list / notifications.markAllRead
-- to the runtime worker's loopback kanban bridge (GET/POST
-- /v1/notifications); the worker relays them here so the office inbox shows
-- the same personal_notifications rows — and the same unread count — the hub
-- bell reads (app/api/notifications/route.ts).
--
-- The caller is the Hermes runtime bridge service account — the same account
-- that calls public.upsert_runtime_agent_presence — never a browser user, so
-- authorization mirrors that function: private.is_hermes_runtime_bridge()
-- (20260809140000_auto_grant_personal_registrar.sql). Scope is exactly one
-- (organization, user): the bridge hands over the tenant identity minted into
-- the office token, and no row of any other owner is ever visible.
--
-- The list mirrors the hub bell's query: the newest 30 rows (hard cap),
-- every status included — suppressed and failed DMs still show, because the
-- inbox is the surface that never depends on Slack working. Mark-all-read
-- touches only read_at/updated_at, the same columns the owner-facing route
-- updates.

create or replace function private.list_office_notifications(
  target_organization_id uuid,
  target_user_id uuid,
  target_limit integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  notification_rows jsonb;
  unread_count integer;
begin
  if not private.is_hermes_runtime_bridge() then
    raise insufficient_privilege
      using message = 'Only the Hermes runtime bridge may read notifications.';
  end if;
  if target_organization_id is null or target_user_id is null then
    raise check_violation using message = 'An organization and user are required.';
  end if;
  if target_limit is null or target_limit < 1 or target_limit > 30 then
    raise check_violation using message = 'Limit must be between 1 and 30.';
  end if;

  select coalesce(jsonb_agg(entry.payload), '[]'::jsonb)
  into notification_rows
  from (
    select jsonb_build_object(
      'id', notification.id,
      'event_kind', notification.event_kind,
      'title', notification.title,
      'body', notification.body,
      'hub_link', notification.hub_link,
      'status', notification.status,
      'error_code', notification.error_code,
      'read_at', notification.read_at,
      'created_at', notification.created_at
    ) as payload
    from public.personal_notifications as notification
    where notification.organization_id = target_organization_id
      and notification.user_id = target_user_id
    order by notification.created_at desc
    limit target_limit
  ) as entry;

  select count(*)::integer
  into unread_count
  from public.personal_notifications as notification
  where notification.organization_id = target_organization_id
    and notification.user_id = target_user_id
    and notification.read_at is null;

  return jsonb_build_object(
    'notifications', notification_rows,
    'unread', unread_count
  );
end;
$$;

grant execute on function private.list_office_notifications(uuid, uuid, integer) to authenticated;
revoke all on function private.list_office_notifications(uuid, uuid, integer) from public, anon;

create or replace function private.mark_office_notifications_read(
  target_organization_id uuid,
  target_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  marked_count integer;
begin
  if not private.is_hermes_runtime_bridge() then
    raise insufficient_privilege
      using message = 'Only the Hermes runtime bridge may update notifications.';
  end if;
  if target_organization_id is null or target_user_id is null then
    raise check_violation using message = 'An organization and user are required.';
  end if;

  update public.personal_notifications
  set read_at = now(),
      updated_at = now()
  where organization_id = target_organization_id
    and user_id = target_user_id
    and read_at is null;
  get diagnostics marked_count = row_count;

  return jsonb_build_object('marked', marked_count);
end;
$$;

grant execute on function private.mark_office_notifications_read(uuid, uuid) to authenticated;
revoke all on function private.mark_office_notifications_read(uuid, uuid) from public, anon;

-- PostgREST only exposes functions on the public schema; the private
-- functions keep the authorization checks.
create or replace function public.list_office_notifications(
  target_organization_id uuid,
  target_user_id uuid,
  target_limit integer default 30
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.list_office_notifications(
    target_organization_id, target_user_id, target_limit
  );
$$;

grant execute on function public.list_office_notifications(uuid, uuid, integer) to authenticated;
revoke all on function public.list_office_notifications(uuid, uuid, integer) from public, anon;

create or replace function public.mark_office_notifications_read(
  target_organization_id uuid,
  target_user_id uuid
)
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select private.mark_office_notifications_read(
    target_organization_id, target_user_id
  );
$$;

grant execute on function public.mark_office_notifications_read(uuid, uuid) to authenticated;
revoke all on function public.mark_office_notifications_read(uuid, uuid) from public, anon;
