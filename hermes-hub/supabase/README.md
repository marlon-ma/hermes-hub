# Supabase setup

Use a dedicated Hermes Supabase project. Do not point this application at the Hawala production database.

1. Apply the migrations in `migrations/`.
2. Configure the `private.hook_restrict_hawala_signup` function as the **Before User Created** Auth Hook.
3. Add approved Hawala employee emails to `private.allowed_hawala_users` from a trusted server or the SQL editor.
4. Configure Google OAuth for the Hawala Workspace domain.
5. Add the project URL and publishable key to `.env.local`.

The allowlist and role assignments are intentionally unavailable through the public Data API.
