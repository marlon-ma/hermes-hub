-- Sharing an agent had no off switch.
--
-- agent_share_grants has carried `revoked_at` since 20260805171608, every access
-- check filters on `revoked_at is null`, and the sharing UI lists the grants —
-- but nothing in the schema or the app ever set the column. The only two writes
-- (20260806023817:456,486) set it back to null to re-activate a grant. So
-- "Everyone at Hawala" was, in practice, permanent.
--
-- The read path already honours revocation, so this is the one missing write.

create or replace function private.revoke_agent_share(target_grant_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_definition_id uuid;
begin
  select grant_row.agent_definition_id into target_definition_id
  from public.agent_share_grants as grant_row
  where grant_row.id = target_grant_id
    and grant_row.revoked_at is null;

  -- Already revoked, or never existed: same answer either way, and staying
  -- quiet keeps this from confirming whether an id exists.
  if target_definition_id is null then
    return;
  end if;

  -- Same authority as granting. can_manage_agent_definition already resolves
  -- owner and manager-role grantees.
  if not (select private.can_manage_agent_definition(target_definition_id)) then
    raise insufficient_privilege using message = 'You cannot manage sharing for this Agent.';
  end if;

  update public.agent_share_grants
  set revoked_at = now()
  where id = target_grant_id
    and revoked_at is null;
end;
$$;

create or replace function public.revoke_agent_share(target_grant_id uuid)
returns void
language sql
security invoker
set search_path = ''
as $$
  select private.revoke_agent_share(target_grant_id);
$$;

revoke all on function private.revoke_agent_share(uuid) from public, anon;
grant execute on function private.revoke_agent_share(uuid) to authenticated;
revoke all on function public.revoke_agent_share(uuid) from public, anon;
grant execute on function public.revoke_agent_share(uuid) to authenticated;
