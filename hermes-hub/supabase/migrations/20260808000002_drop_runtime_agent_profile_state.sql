-- Memory stays in the owner's private container only.
--
-- The runtime_agent_profile_state mirror (MEMORY.md / USER.md / config
-- essentials copied to Supabase by the worker) is removed: mirrored memory was
-- visible to anyone with database access. Pages now read the memory files
-- straight from the runtime through the connection broker.

drop table if exists public.runtime_agent_profile_state;
drop function if exists public.sync_runtime_agent_profile_state;
