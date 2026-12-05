-- Accept profile-scoped skill paths in the agent manifest validator.
--
-- The deployed agent-builder skill now writes each agent into its own Hermes
-- profile: SKILL.md lands under /opt/data/profiles/<slug>/skills/ instead of the
-- shared /opt/data/skills/ tree. runtime-worker/agent_registry_mcp.py already
-- accepts both shapes (SKILL_PATH_PATTERN, agent_registry_mcp.py:50-53), but the
-- SQL validator — the last line of defence for any caller that bypasses the
-- sidecar — still rejected anything outside /opt/data/skills/. The next
-- /create-agent conversation would fail register_agent with
-- 'skill_path is outside the runtime skills tree', and the setup chat only has a
-- success state, so the owner would stare at a card that never arrives.
--
-- This redefines validate_agent_manifest with the skill_path check translated
-- from SKILL_PATH_PATTERN to a POSIX ERE (no non-capturing groups): the two must
-- stay in lockstep, so the next drift is greppable against the Python constant.
-- Everything else in the function is unchanged from 20260806083000.

create or replace function private.validate_agent_manifest(target_manifest jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  cron_entry jsonb;
begin
  if target_manifest is null or coalesce(jsonb_typeof(target_manifest), 'null') <> 'object' then
    raise check_violation using message = 'Agent manifest must be an object.';
  end if;
  if coalesce(jsonb_typeof(target_manifest -> 'schema_version'), 'null') <> 'number'
    or (target_manifest -> 'schema_version')::int <> 1
  then
    raise check_violation using message = 'Unsupported agent manifest schema.';
  end if;
  -- Two shapes are legal, mirroring SKILL_PATH_PATTERN in agent_registry_mcp.py:
  --   /opt/data/skills/...                         (pre-profile, shared tree)
  --   /opt/data/profiles/<slug>/skills/...         (per-agent profile)
  -- POSIX ERE has no (?:...), so the alternation uses a plain group. The tail
  -- allows uppercase because the file is conventionally SKILL.md. The %..%
  -- reject blocks path traversal that the anchored pattern alone would miss.
  if coalesce(target_manifest ->> 'skill_path', '') !~ '^/opt/data/(skills|profiles/[a-z0-9][a-z0-9-]{1,62}/skills)/[a-z0-9][A-Za-z0-9._/-]{0,190}$'
    or coalesce(target_manifest ->> 'skill_path', '') like '%..%'
  then
    raise check_violation using message = 'Agent manifest skill_path is outside the runtime skills tree.';
  end if;
  if coalesce(jsonb_typeof(target_manifest -> 'toolsets'), 'null') <> 'array'
    or jsonb_array_length(target_manifest -> 'toolsets') > 30
    or exists (
      select 1
      from jsonb_array_elements(target_manifest -> 'toolsets') as toolset
      where jsonb_typeof(toolset) <> 'string'
        or toolset #>> '{}' !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
    )
  then
    raise check_violation using message = 'Agent manifest toolsets are invalid.';
  end if;
  if target_manifest ? 'allowed_domains' then
    if coalesce(jsonb_typeof(target_manifest -> 'allowed_domains'), 'null') <> 'array'
      or jsonb_array_length(target_manifest -> 'allowed_domains') > 40
      or exists (
        select 1
        from jsonb_array_elements(target_manifest -> 'allowed_domains') as domain
        where jsonb_typeof(domain) <> 'string'
          or domain #>> '{}' !~ '^[a-z0-9*][a-z0-9.*-]{0,251}[a-z0-9]$'
      )
    then
      raise check_violation using message = 'Agent manifest allowed_domains are invalid.';
    end if;
  end if;
  cron_entry := target_manifest -> 'cron';
  if cron_entry is not null and jsonb_typeof(cron_entry) <> 'null' then
    if jsonb_typeof(cron_entry) <> 'object'
      or coalesce(cron_entry ->> 'expression', '') !~ '^[0-9A-Za-z*/,\- ?#]{1,120}$'
      or coalesce(cron_entry ->> 'timezone', 'UTC') !~ '^[A-Za-z][A-Za-z0-9+_/-]{0,63}$'
    then
      raise check_violation using message = 'Agent manifest cron entry is invalid.';
    end if;
  end if;
end;
$$;

revoke all on function private.validate_agent_manifest(jsonb) from public, anon, authenticated;
