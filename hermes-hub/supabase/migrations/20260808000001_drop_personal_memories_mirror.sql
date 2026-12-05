-- Personal memories stay in the owner's private container only.
--
-- The distilled-memory mirror (personal_memories + sync_personal_memories)
-- is removed: mirrored rows were visible to anyone with database access,
-- which contradicts the personal trust domain. The Memory page reads
-- memory.db straight from the runtime through the connection broker instead.

drop table if exists public.personal_memories;
drop function if exists public.sync_personal_memories(uuid, uuid, text, uuid, jsonb);
