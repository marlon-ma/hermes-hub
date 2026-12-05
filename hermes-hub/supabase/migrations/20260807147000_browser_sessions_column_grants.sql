-- Column-scope the browser worker's browser_sessions UPDATE.
--
-- Every other queue the workers touch is column-scoped (see 20260806170217 for
-- runtime_jobs) precisely so a compromised worker credential cannot rewrite the
-- INTENT of a row — and browser_sessions is the table that records what a human
-- approved. Until now the browser worker's `authenticated` grant covered all 25
-- columns, so it could in principle rewrite requested_domain, approval_id,
-- execution_mode, owner_user_id, expires_at… after approval.
--
-- The grant below is derived by reading every PATCH the worker actually sends
-- (browser-worker/browser_worker.py: _start, _control, _release, _fail,
-- _process_approval_queue) — the execution-state set is exactly:
--   status, provider_session_id, live_view_reference, started_at,
--   completed_at, error_code, error_message, updated_at
-- (the audit spec guessed `live_view_url`; the real column is
-- `live_view_reference`, and the worker also records `provider_session_id` —
-- both are execution state, not intent). A column outside the grant would make
-- PostgREST 403 the whole PATCH and stop the worker — the failure mode the
-- 20260806170217 header warns about — so browser-worker/test_browser_worker.py
-- now asserts every PATCH payload's keys are a subset of this list.
--
-- Intent columns (requested_domain, requested_action, action_level,
-- approval_id, execution_mode, request_shared_live_view, expires_at,
-- owner_user_id, installation_id, browser_profile_id, organization_id,
-- desired_state, current_domain, recording_reference, created_at, id) become
-- immutable post-insert for `authenticated`. Owner control actions are
-- unaffected: users pause/cancel via the SECURITY DEFINER
-- public.control_browser_session(), which runs as the function owner and does
-- not depend on `authenticated` column grants; there is no user UPDATE policy
-- on this table.

revoke update on public.browser_sessions from authenticated;
grant update (
  status,
  provider_session_id,
  live_view_reference,
  started_at,
  completed_at,
  error_code,
  error_message,
  updated_at
) on public.browser_sessions to authenticated;

-- company_integrations was audited for the same treatment (its authenticated
-- UPDATE grant is full-width and shared by operators and workers). Verdict:
-- a column-grant split cannot work there — operators and runtime workers are
-- both `authenticated`, and operators legitimately update display_name /
-- scopes / public_config while workers legitimately flip enabled /
-- secret_reference / status when executing operator-initiated operations
-- (authorize_start, set_enabled, revoke — see finish_company_config in
-- hermes_runtime_worker.py). The row-level distinction is already enforced by
-- the private.enforce_company_integration_update trigger: identity columns
-- (id, organization_id, provider, created_at) are immutable for everyone, and
-- non-managers (workers) are rejected if they touch display_name, access_mode,
-- scopes, public_config or updated_by. Documented here instead of
-- double-enforcing.
comment on table public.company_integrations is
  'Company-domain connector registry. Worker-vs-operator write separation is enforced by trigger private.enforce_company_integration_update (not column grants): identity is immutable, operator-config columns are manager-only, workers may only write execution/health state.';
