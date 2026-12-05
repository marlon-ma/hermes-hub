-- enqueue_personal_slack_event could not return the row it had just inserted.
--
-- The function is `security invoker`, so it runs with the caller's rights — the
-- service key. 20260806000454 granted `insert on runtime_jobs`, which is enough
-- to write the row but not to satisfy the `returning id into created_job_id` on
-- that same statement: RETURNING requires SELECT. Every inbound Slack DM
-- therefore failed with `42501 permission denied for table runtime_jobs`, which
-- the events route surfaced as a bare 503 `queue_failed`.
--
-- Column-scoped on purpose. The function only needs the primary key it just
-- generated; nothing in this path reads a message body, and the service role
-- should not be able to either.

grant select (id) on public.runtime_jobs to service_role;
