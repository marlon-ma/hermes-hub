-- Org Rooms: shared Ask Hawala spaces (the "company channel" model).
--
-- One HQ room per organization (auto-created on first visit), org-visible to
-- every member, durable transcript in Postgres. Ask Hawala turns run on the
-- company runtime, which the org already shares — no per-user container
-- boundary is involved, so a room session can be a single shared id.

create table public.org_rooms (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  kind text not null default 'project' check (kind in ('hq', 'project')),
  name text not null check (char_length(name) between 1 and 80),
  description text check (description is null or char_length(description) <= 240),
  created_by uuid references auth.users(id) on delete set null,
  archived_at timestamptz,
  created_at timestamptz not null default now()
);

-- Exactly one live HQ room per org. Project rooms are unrestricted; the P0 UI
-- only shows rooms, and creating extra ones is a P1 action.
create unique index org_rooms_hq_per_organization
  on public.org_rooms (organization_id)
  where kind = 'hq' and archived_at is null;

create index org_rooms_org_created_idx
  on public.org_rooms (organization_id, archived_at, created_at desc);

create table public.org_room_messages (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.org_rooms(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  author_user_id uuid references auth.users(id) on delete set null,
  role text not null check (role in ('user', 'assistant')),
  content text not null default '' check (char_length(content) <= 40000),
  status text not null default 'complete' check (status in ('streaming', 'complete', 'stopped', 'error')),
  error_text text,
  model text,
  sensitive_data_detected boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index org_room_messages_room_created_idx
  on public.org_room_messages (room_id, created_at);

alter table public.org_rooms enable row level security;
alter table public.org_room_messages enable row level security;

create policy "org members read rooms"
on public.org_rooms for select to authenticated
using (private.is_org_member(organization_id));

create policy "org members create rooms"
on public.org_rooms for insert to authenticated
with check (private.is_org_member(organization_id) and created_by = auth.uid());

create policy "org members read room messages"
on public.org_room_messages for select to authenticated
using (private.is_org_member(organization_id));

create policy "org members send room messages"
on public.org_room_messages for insert to authenticated
with check (
  private.is_org_member(organization_id)
  and role = 'user'
  and author_user_id = auth.uid()
  and status = 'complete'
);

-- Anyone in the org can progress a streaming assistant row (append deltas,
-- mark complete/stopped/error). Content is org-visible anyway; the column
-- grant below keeps this to the transcript columns only.
create policy "org members progress streaming assistant rows"
on public.org_room_messages for update to authenticated
using (private.is_org_member(organization_id) and role = 'assistant' and status = 'streaming')
with check (private.is_org_member(organization_id) and role = 'assistant');

create policy "authors edit their own room messages"
on public.org_room_messages for update to authenticated
using (private.is_org_member(organization_id) and author_user_id = auth.uid() and role = 'user')
with check (private.is_org_member(organization_id) and author_user_id = auth.uid() and role = 'user');

revoke all on public.org_rooms from public, anon;
revoke all on public.org_room_messages from public, anon;

grant select (id, organization_id, kind, name, description, created_by, archived_at, created_at)
on public.org_rooms to authenticated;
grant insert (organization_id, kind, name, description, created_by)
on public.org_rooms to authenticated;

grant select (
  id, room_id, organization_id, author_user_id, role, content, status,
  error_text, model, sensitive_data_detected, created_at, updated_at
) on public.org_room_messages to authenticated;
grant insert (
  room_id, organization_id, author_user_id, role, content, status,
  error_text, model, sensitive_data_detected
) on public.org_room_messages to authenticated;
grant update (content, status, error_text, updated_at)
on public.org_room_messages to authenticated;
