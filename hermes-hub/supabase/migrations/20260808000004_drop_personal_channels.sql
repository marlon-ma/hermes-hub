-- Remove the Channels messaging surface entirely.
--
-- The Connections page and /api/personal/channels routes were deleted in the
-- app; this migration drops the mirror tables the runtime worker no longer
-- writes, removes the worker-only sync RPCs, and narrows personal_runtime_ops
-- back to persona / skills / triggers (soul_write, skill_*, trigger_*).
-- Personal data itself never lived here — channel state/pairings were
-- operational mirrors only.

-- 1) Clear any historical channel/pairing ops so the tightened CHECK below
--    can apply without waiting on old rows.
delete from public.personal_runtime_ops
where op_kind in ('channel_connect', 'channel_disconnect', 'pairing_approve', 'pairing_revoke');

-- 2) Drop the channel mirror tables (cascades RLS policies + triggers).
drop table if exists public.personal_channel_pairings cascade;
drop table if exists public.personal_channel_state cascade;

-- 3) Drop the worker-only definer RPCs that wrote those mirrors.
drop function if exists public.sync_personal_channel_state(uuid, jsonb);
drop function if exists public.sync_personal_channel_pairings(uuid, text, jsonb);
drop function if exists public.deny_personal_channel_pairing(uuid);

-- 4) Narrow the ops vocabulary: channels are gone, webhook stays for triggers.
alter table public.personal_runtime_ops
  drop constraint personal_runtime_ops_op_kind_check,
  add constraint personal_runtime_ops_op_kind_check
  check (op_kind in (
    'soul_write',
    'skill_toggle', 'skill_install',
    'trigger_create', 'trigger_remove', 'trigger_test'
  ));

alter table public.personal_runtime_ops
  drop constraint personal_runtime_ops_platform_check,
  add constraint personal_runtime_ops_platform_check
  check (platform is null or platform in ('webhook'));
