-- Provision the Agent registry service account.
--
-- Run this once per Supabase project, in the SQL editor, as a project owner.
-- It is deliberately NOT a migration: it creates a credential and grants it
-- scope, which is environment-specific and must never be replayed blindly.
--
--   1. Replace REPLACE_WITH_REGISTRAR_PASSWORD below with the password you put
--      in <slug>-agent-registry.env as REGISTRAR_PASSWORD.
--   2. Run the whole file in one go. It is a single transaction.
--   3. Keep the password out of git. This file must be committed with the
--      placeholder intact.
--
-- Why the onboarding rows get stripped
-- ------------------------------------
-- private.handle_new_hawala_user() fires on every auth.users insert and
-- performs full employee onboarding: an organization membership, an agent
-- profile, and default access to the Company Brain runtime. That is correct for
-- a person and wrong for a service account — the registrar only ever needs to
-- call register_runtime_agent_definition for one Personal runtime.
--
-- The trigger cannot be skipped (auth.users is owned by supabase_auth_admin),
-- so this script lets it run and then removes what it granted. The end state
-- matches the existing runtime-bridge service account: an auth user with zero
-- memberships and zero workspace access.
--
-- Verified beforehand against this schema: a service account with no membership
-- is refused by private.registrar_serves_runtime before its grant row exists
-- and authorised after it, and registration then succeeds. Membership is not
-- part of the authorisation path.

begin;

-- 1. The allowlist trigger will refuse the insert without this row.
--    private.allowed_hawala_users has no unique constraint on email, so guard
--    with NOT EXISTS rather than ON CONFLICT — the latter would never fire and
--    a re-run would leave duplicate rows behind.
insert into private.allowed_hawala_users (email, hawala_employee_id, display_name, role, status)
select 'agent-registry@example.com', 'svc-agent-registry', 'Agent Registry (service)', 'employee', 'active'
where not exists (
  select 1 from private.allowed_hawala_users where lower(email) = 'agent-registry@example.com'
);

-- 2. Create the account. The onboarding trigger runs here.
--
--    The empty-string token columns are load-bearing. Postgres accepts NULL,
--    but GoTrue scans these into non-nullable Go strings, so a NULL makes every
--    password login fail with
--      "error finding user: sql: Scan error on column index 3, name
--       \"confirmation_token\": converting NULL to string is unsupported"
--    and a 500 from /token. Supabase's own signup path writes '' — match it.
with new_user as (
  insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at, is_sso_user, is_anonymous,
    confirmation_token, recovery_token, email_change_token_new, email_change,
    phone_change, phone_change_token, email_change_token_current, reauthentication_token
  ) values (
    '00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated',
    'agent-registry@example.com',
    extensions.crypt('REPLACE_WITH_REGISTRAR_PASSWORD', extensions.gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"kind":"service_account","purpose":"agent registry sidecar"}'::jsonb,
    now(), now(), false, false,
    '', '', '', '', '', '', '', ''
  ) returning id, email
)
insert into auth.identities (id, provider_id, user_id, identity_data, provider, created_at, updated_at)
select gen_random_uuid(), id::text, id,
       jsonb_build_object('sub', id::text, 'email', email, 'email_verified', true),
       'email', now(), now()
from new_user;

-- 3. Strip everything the onboarding trigger granted. A registrar is not an
--    employee: no organization membership, no Company Brain access.
delete from public.runtime_workspace_access
where user_id = (select id from auth.users where email = 'agent-registry@example.com');

delete from public.agent_profiles
where user_id = (select id from auth.users where email = 'agent-registry@example.com');

delete from public.memberships
where user_id = (select id from auth.users where email = 'agent-registry@example.com');

-- 4. Retire the allowlist entry so the seat cannot be claimed again.
--    'disabled' is the only non-active value the status CHECK constraint
--    accepts (active | disabled).
update private.allowed_hawala_users
set status = 'disabled'
where lower(email) = 'agent-registry@example.com';

-- 5. Grant the registrar exactly the Personal runtimes it serves.
--    Re-run this insert alone for every new Personal runtime.
insert into public.runtime_agent_registrars (user_id, runtime_id, organization_id, label)
select registrar.id, runtime.id, runtime.organization_id, 'personal ' || left(runtime.id::text, 8)
from auth.users as registrar
cross join public.runtime_instances as runtime
where registrar.email = 'agent-registry@example.com'
  and runtime.workspace_mode = 'personal'
  and runtime.status = 'ready'
on conflict (user_id, runtime_id) do nothing;

commit;

-- 6. Verify. Expect: memberships 0, workspace_access 0, grants >= 1.
select
  (select count(*) from public.memberships m
     join auth.users u on u.id = m.user_id
    where u.email = 'agent-registry@example.com') as memberships_must_be_zero,
  (select count(*) from public.runtime_workspace_access a
     join auth.users u on u.id = a.user_id
    where u.email = 'agent-registry@example.com') as workspace_access_must_be_zero,
  (select count(*) from public.runtime_agent_registrars r
     join auth.users u on u.id = r.user_id
    where u.email = 'agent-registry@example.com' and r.revoked_at is null) as grants,
  (select id from auth.users where email = 'agent-registry@example.com') as registrar_user_id;
