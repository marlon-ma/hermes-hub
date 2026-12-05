-- Append-only follow-up to 20260824120000_personal_composio_control_plane.sql.
--
-- personal_composio_triggers stored the remote Composio trigger-instance id only
-- inside the row's opaque `config` JSON. Offboarding (lib/composio/offboarding.ts)
-- must delete that remote instance during teardown, and a first-class column is
-- the clean authority for it — no JSON path digging in the ordered sweep, and a
-- plain SELECT the service-role offboarding store can project directly.
--
-- Nullable on purpose: a row may exist before its remote instance is registered,
-- and legacy rows created before this column carry NULL (offboarding treats NULL
-- as "never registered remotely" and skips the remote delete).

alter table public.personal_composio_triggers
  add column composio_trigger_id text;

comment on column public.personal_composio_triggers.composio_trigger_id is
  'Remote Composio trigger-instance id (the handle offboarding deletes upstream). Nullable: NULL means the row has no registered remote instance. Not a secret — an opaque provider id, never a credential.';
