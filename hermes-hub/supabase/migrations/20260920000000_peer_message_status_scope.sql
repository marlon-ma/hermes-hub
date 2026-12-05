-- Qualify sender scope: target_runtime_id is both an argument and a table column.
create or replace function public.agent_peer_message_status(
  target_runtime_id uuid,
  target_message_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  row_record public.agent_peer_messages%rowtype;
begin
  if not (select private.registrar_serves_runtime(target_runtime_id)) then
    raise insufficient_privilege using message = 'This registrar is not authorized for that runtime.';
  end if;
  if target_message_id is null
    or target_message_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  then
    raise check_violation using message = 'Message id is invalid.';
  end if;
  select message.* into row_record from public.agent_peer_messages as message
  where message.id = $2::uuid and message.sender_runtime_id = $1;
  if row_record.id is null then
    raise insufficient_privilege using message = 'This runtime did not send that message.';
  end if;
  return jsonb_build_object(
    'message_id', row_record.id,
    'status', row_record.status,
    'reply', row_record.reply,
    'error_message', row_record.error_message,
    'created_at', row_record.created_at,
    'completed_at', row_record.completed_at
  );
end;
$$;
