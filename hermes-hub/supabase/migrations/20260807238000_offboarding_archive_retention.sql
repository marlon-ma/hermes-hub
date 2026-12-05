-- Offboarding archive retention enforcement.
--
-- personal_offboardings.archive_expires_at is set when the encrypted archive
-- is written (ARCHIVE_RETENTION_DAYS in runtime-worker/personal_offboarding.py).
-- v1 recorded the expiry but nothing deleted the archive or its key. This
-- adds the deleted-marker column the worker sweep patches after it destroys
-- the pair, so a rerun knows the retention promise was already kept.

alter table public.personal_offboardings
  add column archive_deleted_at timestamptz;

create index personal_offboardings_archive_due_idx
  on public.personal_offboardings (archive_expires_at)
  where archive_expires_at is not null and archive_deleted_at is null;
