-- A2A inbound: peer tokens the Hub issues for external agents.
--
-- Upstream hermes-agent v0.21 speaks the A2A protocol on its own listener,
-- but its peer tokens are a flat env list on the runtime with no per-agent
-- scoping and no way to rotate without a restart. So the Hub fronts it:
-- an external caller presents a Hub-issued token at /api/a2a/<agent>/…, the
-- Hub checks it against this table (hash only), and forwards to the runtime
-- with the runtime's own single "hub" peer token. Rows are owner-scoped like
-- agent installations; the plaintext token is shown once at creation.

create table public.a2a_peer_tokens (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  agent_definition_id uuid not null references public.agent_definitions(id) on delete cascade,
  peer_name text not null check (peer_name ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  token_hash text not null check (token_hash ~ '^[a-f0-9]{64}$'),
  token_prefix text not null check (char_length(token_prefix) between 4 and 12),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);

create unique index a2a_peer_tokens_hash_idx on public.a2a_peer_tokens (token_hash);
create index a2a_peer_tokens_agent_idx on public.a2a_peer_tokens (agent_definition_id, created_at desc);

alter table public.a2a_peer_tokens enable row level security;

create policy "owners manage their agents' peer tokens"
  on public.a2a_peer_tokens for all to authenticated
  using (owner_user_id = (select auth.uid()))
  with check (
    owner_user_id = (select auth.uid())
    and exists (
      select 1 from public.agent_installations as installation
      where installation.agent_definition_id = a2a_peer_tokens.agent_definition_id
        and installation.owner_user_id = (select auth.uid())
        and installation.organization_id = a2a_peer_tokens.organization_id
    )
  );

revoke all on public.a2a_peer_tokens from public, anon;
grant select, insert, update on public.a2a_peer_tokens to authenticated;

-- Public-route lookup: the Hub's admin client resolves a presented token to
-- the agent it may reach. Security definer, hash in, minimal projection out;
-- also bumps last_used_at.
create or replace function public.resolve_a2a_peer_token(target_token_hash text)
returns table (
  token_id uuid,
  agent_definition_id uuid,
  organization_id uuid,
  owner_user_id uuid,
  peer_name text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  found public.a2a_peer_tokens%rowtype;
begin
  if target_token_hash is null or target_token_hash !~ '^[a-f0-9]{64}$' then
    return;
  end if;
  select * into found from public.a2a_peer_tokens as row_
  where row_.token_hash = target_token_hash
    and row_.revoked_at is null
    and (row_.expires_at is null or row_.expires_at > now());
  if found.id is null then
    return;
  end if;
  update public.a2a_peer_tokens set last_used_at = now() where id = found.id;
  return query select found.id, found.agent_definition_id, found.organization_id, found.owner_user_id, found.peer_name;
end;
$$;

revoke all on function public.resolve_a2a_peer_token(text) from public, anon, authenticated;
grant execute on function public.resolve_a2a_peer_token(text) to service_role;
