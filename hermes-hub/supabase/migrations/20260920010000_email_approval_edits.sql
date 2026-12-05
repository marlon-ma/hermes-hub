-- Explicit owner edits are saved atomically with approval, separately from the
-- immutable model proposal. Unlike automatic previews, these contain text the
-- owner deliberately submitted. Existing owner/worker RLS protects reads.
alter table public.approvals add column email_edit jsonb;

create function private.validate_approval_email_edit() returns trigger
language plpgsql set search_path = '' as $$
declare item jsonb; field text;
begin
  if new.email_edit is null then return new; end if;
  if tg_op = 'UPDATE' and old.status <> 'pending' then
    raise check_violation using message = 'Resolved email edits are immutable.';
  end if;
  if new.status <> 'approved' or new.expires_at <= now()
     or coalesce(new.payload_summary->>'toolkit', '') <> 'gmail'
     or coalesce(new.payload_summary->>'tool', '') not in ('GMAIL_SEND_EMAIL', 'GMAIL_REPLY_TO_THREAD') then
    raise check_violation using message = 'Only pending Gmail sends and replies can be edited.';
  end if;
  if jsonb_typeof(new.email_edit) <> 'object' or octet_length(new.email_edit::text) > 120000
     or not (new.email_edit ?& array['to','cc','bcc','subject','body'])
     or new.email_edit - array['to','cc','bcc','subject','body'] <> '{}'::jsonb then
    raise check_violation using message = 'Invalid email edit.';
  end if;
  foreach field in array array['to','cc','bcc'] loop
    if jsonb_typeof(new.email_edit->field) <> 'array' then raise check_violation using message = 'Invalid recipients.'; end if;
    if jsonb_array_length(new.email_edit->field) > 50 or (field = 'to' and jsonb_array_length(new.email_edit->field) = 0) then
      raise check_violation using message = 'Invalid recipients.';
    end if;
    for item in select value from jsonb_array_elements(new.email_edit->field) loop
      if jsonb_typeof(item) <> 'string' or length(item #>> '{}') > 254 or (item #>> '{}') !~ '^[^[:space:]@,;<>]+@[^[:space:]@,;<>]+\.[^[:space:]@,;<>]+$' then
        raise check_violation using message = 'Invalid recipient address.';
      end if;
    end loop;
  end loop;
  if jsonb_typeof(new.email_edit->'subject') <> 'string' or length(new.email_edit->>'subject') > 998
     or (new.email_edit->>'subject') ~ E'[\r\n]'
     or jsonb_typeof(new.email_edit->'body') <> 'string' or length(new.email_edit->>'body') > 16000
     or length(btrim(new.email_edit->>'body')) = 0 then
    raise check_violation using message = 'Invalid subject or message.';
  end if;
  return new;
end;
$$;
create trigger validate_approval_email_edit before insert or update on public.approvals
for each row execute function private.validate_approval_email_edit();
grant update (email_edit) on public.approvals to authenticated;
