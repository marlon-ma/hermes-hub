-- Product decision (2026-08-08): My Saad (personal) is the default workspace.
-- Historically company was default, so Tasks' New Task dialog and runtime
-- ordering opened on Ask Hawala. Clear the company default first (the
-- one-default partial unique index forbids two defaults per user), then mark
-- the personal runtime default for every enabled workspace.

update public.runtime_workspace_access
set is_default = false
where workspace_mode = 'company';

update public.runtime_workspace_access
set is_default = true
where workspace_mode = 'personal'
  and enabled;
