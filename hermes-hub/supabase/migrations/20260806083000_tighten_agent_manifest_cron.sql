-- Tighten cron validation in the agent manifest.
--
-- 20260806080000 only bounded `cron.expression` by length, so a manifest with
-- an expression like `0 9 & & &` was accepted at the database layer even though
-- runtime-worker/agent_registry_mcp.py rejects it. The SQL side is the last
-- line of defence for any future caller that does not go through that sidecar,
-- so the two must agree: the same character set the Python validator allows.
--
-- The value is descriptive — the actual schedule lives in Hermes' own cronjob
-- entry — but the Hub renders it, and unvalidated text should not reach a page.

create or replace function private.validate_agent_manifest(target_manifest jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
declare
  cron_entry jsonb;
begin
  -- Every check below coalesces the type probe. jsonb_typeof(NULL) is NULL, so
  -- an unqualified `<> 'array'` on a missing key yields NULL, which plpgsql
  -- treats as false — a missing skill_path or toolsets list would sail through.
  if target_manifest is null or coalesce(jsonb_typeof(target_manifest), 'null') <> 'object' then
    raise check_violation using message = 'Agent manifest must be an object.';
  end if;
  if coalesce(jsonb_typeof(target_manifest -> 'schema_version'), 'null') <> 'number'
    or (target_manifest -> 'schema_version')::int <> 1
  then
    raise check_violation using message = 'Unsupported agent manifest schema.';
  end if;
  -- Uppercase is allowed in the tail because the file is conventionally SKILL.md.
  if coalesce(target_manifest ->> 'skill_path', '') !~ '^/opt/data/skills/[a-z0-9][A-Za-z0-9._/-]{0,190}$'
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
      -- Character set matches CRON_EXPRESSION_PATTERN in agent_registry_mcp.py.
      or coalesce(cron_entry ->> 'expression', '') !~ '^[0-9A-Za-z*/,\- ?#]{1,120}$'
      or coalesce(cron_entry ->> 'timezone', 'UTC') !~ '^[A-Za-z][A-Za-z0-9+_/-]{0,63}$'
    then
      raise check_violation using message = 'Agent manifest cron entry is invalid.';
    end if;
  end if;
end;
$$;

revoke all on function private.validate_agent_manifest(jsonb) from public, anon, authenticated;
