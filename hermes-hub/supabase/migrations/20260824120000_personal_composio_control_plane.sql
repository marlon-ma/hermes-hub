-- Personal Composio control plane: non-secret bookkeeping for the privacy-first
-- integration platform (plan: docs/plans/2026-08-24-composio-personal-integration-platform.md,
-- amendments: docs/plans/2026-08-24-composio-plan-review.md).
--
-- Trust boundary, restated as schema rules:
--   * Supabase stores ONLY control-plane records. Provider OAuth credentials
--     live in Composio; the Personal project key lives in the host broker's
--     0600 env file. Neither may ever appear in a column here.
--   * Browsers (authenticated role) may at most SELECT their own rows. Every
--     mutation happens through the service role (RLS-bypassing), which only the
--     Hub server and host worker hold. No insert/update/delete grant or policy
--     is issued to authenticated on any of these tables.
--   * The sessions table is service-role only: even an owner's browser has no
--     reason to read a session record, ciphertext or not.

-- ---------------------------------------------------------------------------
-- personal_composio_accounts: one row per (user, Composio connected account).

create table public.personal_composio_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  -- Restrict: offboarding must disable/revoke connections BEFORE destroying the
  -- runtime (security invariant 12); a dangling account row would hide a live
  -- provider grant.
  runtime_id uuid not null references public.runtime_instances(id) on delete restrict,
  toolkit_slug text not null check (toolkit_slug ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  connected_account_id text not null check (length(connected_account_id) between 1 and 128),
  account_label text check (account_label is null or length(account_label) <= 120),
  -- Masked hint only ("a•••@example.com" / "example.com"), never a full
  -- provider identifier the owner did not already choose to show.
  provider_account_hint text check (provider_account_hint is null or length(provider_account_hint) <= 120),
  status text not null default 'active'
    check (status in ('active', 'disabled', 'revoked', 'error')),
  permissions jsonb not null default '{}'::jsonb check (jsonb_typeof(permissions) = 'object'),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (user_id, connected_account_id)
);

comment on table public.personal_composio_accounts is
  'Non-secret metadata for a user''s private Composio connected accounts. Provider OAuth credentials are prohibited in every column: Composio holds them; Hermes stores identifiers, labels, and health only.';
comment on column public.personal_composio_accounts.provider_account_hint is
  'Masked email/domain hint only. Never a full provider identifier or credential.';

create index personal_composio_accounts_user_idx
  on public.personal_composio_accounts (user_id, status);
create index personal_composio_accounts_runtime_idx
  on public.personal_composio_accounts (runtime_id, status);

-- ---------------------------------------------------------------------------
-- personal_composio_sessions: one Composio Session per Personal Runtime.
-- Service-role/worker plumbing only; no browser surface at all.

create table public.personal_composio_sessions (
  runtime_id uuid primary key references public.runtime_instances(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id_ciphertext text not null check (length(session_id_ciphertext) between 1 and 4096),
  config_version integer not null check (config_version >= 1),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.personal_composio_sessions is
  'Service-role-only mapping from a Personal Runtime to its Composio Session. Plaintext session identifiers/URLs are prohibited: only ciphertext is stored, and no authenticated-role policy or grant exists.';
comment on column public.personal_composio_sessions.session_id_ciphertext is
  'Ciphertext only (encrypted server-side before persistence). Never a plaintext session URL or session identifier.';

create index personal_composio_sessions_user_idx
  on public.personal_composio_sessions (user_id);

-- ---------------------------------------------------------------------------
-- personal_tool_policies: the deny-by-default action registry. Rows come from
-- the versioned, source-controlled seed (service role); absence means blocked.

create table public.personal_tool_policies (
  id uuid primary key default gen_random_uuid(),
  toolkit_slug text not null check (toolkit_slug ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  tool_slug text not null check (tool_slug ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$'),
  tool_version text not null check (length(tool_version) between 1 and 40),
  decision text not null check (decision in ('read', 'draft', 'approval', 'blocked')),
  constraints jsonb not null default '{}'::jsonb check (jsonb_typeof(constraints) = 'object'),
  output_byte_ceiling integer not null check (output_byte_ceiling between 1 and 16777216),
  allowed_trigger_slugs text[] not null default '{}'::text[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (toolkit_slug, tool_slug, tool_version)
);

comment on table public.personal_tool_policies is
  'Reviewed, non-secret tool policy registry. Tools absent from this table are blocked (deny by default). Seeded from source control by the service role; not admin-editable arbitrary JSON.';

create index personal_tool_policies_toolkit_idx
  on public.personal_tool_policies (toolkit_slug, decision);

-- ---------------------------------------------------------------------------
-- personal_composio_triggers: opt-in automations, owner-scoped.

create table public.personal_composio_triggers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  -- Restrict for the same offboarding-ordering reason as accounts.
  runtime_id uuid not null references public.runtime_instances(id) on delete restrict,
  connected_account_id text not null check (length(connected_account_id) between 1 and 128),
  toolkit_slug text not null check (toolkit_slug ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  trigger_slug text not null check (trigger_slug ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$'),
  enabled boolean not null default false,
  config jsonb not null default '{}'::jsonb check (
    jsonb_typeof(config) = 'object' and octet_length(config::text) <= 8192
  ),
  last_event_at timestamptz,
  failure_count integer not null default 0 check (failure_count >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, connected_account_id, trigger_slug)
);

comment on table public.personal_composio_triggers is
  'Owner-scoped Composio trigger subscriptions. Event bodies are prohibited here: only minimized filter/config data is stored, and delivered events are queued elsewhere after minimization.';
comment on column public.personal_composio_triggers.config is
  'Minimized trigger configuration (filters, delivery options) only. Never event bodies, provider payloads, or credentials.';

create index personal_composio_triggers_user_idx
  on public.personal_composio_triggers (user_id, enabled);
create index personal_composio_triggers_runtime_idx
  on public.personal_composio_triggers (runtime_id, enabled);

-- ---------------------------------------------------------------------------
-- personal_tool_audit: append-only execution audit. Digest + redacted summary,
-- never raw arguments or provider responses.

create table public.personal_tool_audit (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  -- No FK: audit history must outlive runtime destruction (retention policy
  -- decides deletion, not a cascade from offboarding).
  runtime_id uuid not null,
  connected_account_id text not null check (length(connected_account_id) between 1 and 128),
  toolkit_slug text not null check (toolkit_slug ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  tool_slug text not null check (tool_slug ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$'),
  tool_version text not null check (length(tool_version) between 1 and 40),
  policy_decision text not null check (policy_decision in ('read', 'draft', 'approval', 'blocked')),
  approval_id uuid references public.approvals(id) on delete set null,
  -- sha256 hex over the canonical request bytes (same shape the approval loop
  -- digests). The digest stands in for the arguments; raw arguments are never
  -- written to this table.
  request_digest text not null check (request_digest ~ '^[0-9a-f]{64}$'),
  summary jsonb not null default '{}'::jsonb check (
    jsonb_typeof(summary) = 'object' and octet_length(summary::text) <= 8192
  ),
  response_bytes integer check (response_bytes is null or response_bytes >= 0),
  latency_ms integer check (latency_ms is null or latency_ms >= 0),
  composio_log_id text check (composio_log_id is null or length(composio_log_id) <= 128),
  outcome text not null check (outcome in ('ok', 'error', 'refused', 'timeout', 'uncertain')),
  created_at timestamptz not null default now()
);

comment on table public.personal_tool_audit is
  'Append-only tool execution audit. Raw provider payloads, raw tool arguments, and credentials of any kind are prohibited in every column: store the request digest, a redacted structured summary, byte counts, timings, IDs, and outcome only.';
comment on column public.personal_tool_audit.summary is
  'Redacted structured summary for display. Never raw arguments, provider responses, or credentials.';

create index personal_tool_audit_user_idx
  on public.personal_tool_audit (user_id, created_at desc);
create index personal_tool_audit_runtime_idx
  on public.personal_tool_audit (runtime_id, created_at desc);

-- ---------------------------------------------------------------------------
-- updated_at upkeep. Mutations arrive only via the service role (no
-- authenticated grants below), so a plain touch trigger suffices — there is no
-- browser-facing transition to police here.

create or replace function private.touch_composio_control_plane_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function private.touch_composio_control_plane_updated_at()
  from public, anon, authenticated;

create trigger touch_personal_composio_accounts_updated_at
before update on public.personal_composio_accounts
for each row execute function private.touch_composio_control_plane_updated_at();

create trigger touch_personal_composio_sessions_updated_at
before update on public.personal_composio_sessions
for each row execute function private.touch_composio_control_plane_updated_at();

create trigger touch_personal_tool_policies_updated_at
before update on public.personal_tool_policies
for each row execute function private.touch_composio_control_plane_updated_at();

create trigger touch_personal_composio_triggers_updated_at
before update on public.personal_composio_triggers
for each row execute function private.touch_composio_control_plane_updated_at();

-- ---------------------------------------------------------------------------
-- Row level security. Deny-by-default: every table gets RLS; only explicitly
-- listed read paths exist for the authenticated role, and none for anon.

alter table public.personal_composio_accounts enable row level security;
alter table public.personal_composio_sessions enable row level security;
alter table public.personal_tool_policies enable row level security;
alter table public.personal_composio_triggers enable row level security;
alter table public.personal_tool_audit enable row level security;

create policy "owners view their composio accounts"
on public.personal_composio_accounts
for select to authenticated
using (user_id = (select auth.uid()));

-- personal_composio_sessions: NO policies on purpose. Only the service role
-- (which bypasses RLS) touches session rows.

create policy "authenticated view the tool policy registry"
on public.personal_tool_policies
for select to authenticated
using (true);

create policy "owners view their composio triggers"
on public.personal_composio_triggers
for select to authenticated
using (user_id = (select auth.uid()));

create policy "owners view their tool audit"
on public.personal_tool_audit
for select to authenticated
using (user_id = (select auth.uid()));

-- Grants. Supabase default privileges would hand anon/authenticated full DML;
-- strip everything, then re-grant SELECT only where a policy above allows it.
revoke all on public.personal_composio_accounts from public, anon, authenticated;
revoke all on public.personal_composio_sessions from public, anon, authenticated;
revoke all on public.personal_tool_policies from public, anon, authenticated;
revoke all on public.personal_composio_triggers from public, anon, authenticated;
revoke all on public.personal_tool_audit from public, anon, authenticated;

grant select on public.personal_composio_accounts to authenticated;
grant select on public.personal_tool_policies to authenticated;
grant select on public.personal_composio_triggers to authenticated;
grant select on public.personal_tool_audit to authenticated;
-- personal_composio_sessions: no grant to authenticated or anon at all.
